var fs = require("fs");
var cfg = require("./config");
var cdp = require("./cdp");
var login = require("./login");

var config = cfg.config;
var name_pattern = /^[A-Za-z0-9_]{1,32}$/;
var realm_pattern = /^[A-Za-z0-9_-]{1,32}$/;

var browser = null;
var tabs = Object.create(null);
var lent = Object.create(null);
var poll_timer = null;
var queue = Promise.resolve();

function enqueue(job) {
    var run = queue.then(job);
    queue = run.catch(function () { return null; });
    return run;
}

function launch_options(code_slot, graphics) {
    var options = {};
    if (!graphics) {
        options.no_graphics = "1";
        options.no_html = "1";
    }
    if (code_slot) options.code = code_slot;
    return options;
}

function game_url(name, region, server, code_slot, graphics) {
    var options = launch_options(code_slot, graphics);
    var query = Object.keys(options).map(function (k) { return k + "=" + encodeURIComponent(options[k]); }).join("&");
    return config.origin + "/character/" + encodeURIComponent(name) + "/in/" + encodeURIComponent(region) + "/" + encodeURIComponent(server) + "/" + (query ? "?" + query : "");
}

function server_of_path(pathname) {
    var match = /^\/character\/[^\/]+\/in\/([^\/]+)\/([^\/]+)\/?$/.exec(String(pathname || ""));
    return match ? { region: decodeURIComponent(match[1]), server: decodeURIComponent(match[2]) } : null;
}

function keep_options_script(options) {
    return "(function(){try{if(window.top!==window)return;" +
        "if(!/^\\/character\\/[^\\/]+\\/in\\/[^\\/]+\\/[^\\/]+\\/?$/.test(location.pathname))return;" +
        "var wanted=" + JSON.stringify(options) + ";var params=new URLSearchParams(location.search);var changed=false;" +
        "Object.keys(wanted).forEach(function(k){if(!params.get(k)){params.set(k,wanted[k]);changed=true}});" +
        "if(changed)location.replace(location.pathname+'?'+params.toString())}catch(e){}})();";
}

var snapshot_expression = "JSON.stringify((function(){var s={" +
    "user:typeof user_id!=='undefined'?String(user_id||''):null," +
    "inside:typeof inside!=='undefined'?String(inside):''," +
    "name:(typeof character!=='undefined'&&character&&character.name)||''," +
    "connected:!!(typeof socket!=='undefined'&&socket&&socket.connected)," +
    "loaded:!!(typeof game_loaded!=='undefined'&&game_loaded)," +
    "code_run:!!(typeof code_run!=='undefined'&&code_run)," +
    "path:location.pathname};" +
    "if(s.inside!=='game'||!s.connected){s.text=(document.body&&document.body.innerText||'').replace(/\\s+/g,' ').trim().slice(0,180)}" +
    "return s})())";

function classify_snapshot(s) {
    if (!s) return { state: "unresponsive", detail: "" };
    if (s.user === null) return { state: "loading", detail: "" };
    if (!s.user) return { state: "needs_login", detail: "Not logged in" };
    if (s.inside === "selection") return { state: "char_select", detail: s.text || "Stuck on character select" };
    if (s.inside !== "game" || !s.name) return { state: "loading", detail: s.text || s.path || "" };
    if (!s.connected || !s.loaded) return { state: "disconnected", detail: s.text || "" };
    return { state: s.code_run ? "playing" : "code_stopped", detail: "" };
}

async function ensure_browser() {
    if (browser && !browser.closed) return browser;
    fs.mkdirSync(config.headless_profile, { recursive: true });
    var executable = cfg.find_browser();
    var args = cfg.common_flags(config.headless_profile).concat(["--headless=new", "--disable-gpu", "about:blank"]);
    var launched = await cdp.launch(executable, args);
    browser = launched;
    browser.initial_targets = ((await launched.send("Target.getTargets", {}, null, 3000).catch(function () { return {}; })).targetInfos || [])
        .filter(function (t) { return t.type === "page"; })
        .map(function (t) { return t.targetId; });
    browser.on(function (message) {
        if (message.method === "Connection.closed" && browser === launched) {
            browser = null;
            tabs = Object.create(null);
            stop_poll();
            return;
        }
        if (message.method === "Page.javascriptDialogOpening" && message.sessionId) {
            launched.send("Page.handleJavaScriptDialog", { accept: true }, message.sessionId).catch(function () { });
        }
        if (message.method === "Target.targetDestroyed" && message.params && message.params.targetId) {
            Object.keys(tabs).forEach(function (name) {
                if (tabs[name].target_id === message.params.targetId) delete tabs[name];
            });
        }
    });
    await browser.send("Target.setDiscoverTargets", { discover: true });
    if (!poll_timer) poll_timer = setInterval(poll, config.check_ms);
    return browser;
}

function stop_poll() {
    if (poll_timer) {
        clearInterval(poll_timer);
        poll_timer = null;
    }
}

function shut_if_idle() {
    if (Object.keys(tabs).length > 0) return;
    stop_poll();
    if (browser) {
        var closing = browser;
        browser = null;
        closing.kill();
    }
}

async function poll() {
    if (!browser || browser.closed) return;
    var names = Object.keys(tabs);
    for (var i = 0; i < names.length; i++) {
        var tab = tabs[names[i]];
        if (!tab || !tab.session_id) continue;
        try {
            var reply = await browser.send("Runtime.evaluate", { expression: snapshot_expression, returnByValue: true }, tab.session_id, 5000);
            var snap = JSON.parse(reply.result.value);
            var info = classify_snapshot(snap);
            tab.state = info.state;
            tab.detail = info.detail;
            if (tab.state === "needs_login") login.mark(false);
            else if (tab.state === "playing" || tab.state === "code_stopped") login.mark(true);
        } catch (error) {
            tab.state = "unresponsive";
            tab.detail = "";
        }
    }
}

async function open_tab(name, region, server, code_slot) {
    if (tabs[name]) return { ok: true, already: true };
    var conn = await ensure_browser();
    var created = await conn.send("Target.createTarget", { url: "about:blank", newWindow: true });
    if (conn.initial_targets && conn.initial_targets.length) {
        conn.initial_targets.splice(0).forEach(function (target_id) {
            if (target_id !== created.targetId) {
                conn.send("Target.closeTarget", { targetId: target_id }).catch(function () { });
            }
        });
    }
    var tab = {
        name: name,
        region: region,
        server: server,
        code_slot: code_slot,
        target_id: created.targetId,
        session_id: null,
        state: "loading"
    };
    tabs[name] = tab;
    try {
        tab.session_id = (await conn.send("Target.attachToTarget", { targetId: tab.target_id, flatten: true })).sessionId;
        await conn.send("Page.enable", {}, tab.session_id);
        await conn.send("Emulation.setFocusEmulationEnabled", { enabled: true }, tab.session_id).catch(function () { });
        await conn.send("Page.addScriptToEvaluateOnNewDocument", { source: keep_options_script(launch_options(code_slot, false)) }, tab.session_id);
        await conn.send("Page.navigate", { url: game_url(name, region, server, code_slot, false) }, tab.session_id, 30000);
        return { ok: true };
    } catch (error) {
        delete tabs[name];
        conn.send("Target.closeTarget", { targetId: tab.target_id }).catch(function () { });
        shut_if_idle();
        throw error;
    }
}

async function close_tab(name) {
    var tab = tabs[name];
    if (!tab) return { ok: true, already: true };
    delete tabs[name];
    if (browser && !browser.closed) {
        await browser.send("Target.closeTarget", { targetId: tab.target_id }).catch(function () { });
    }
    shut_if_idle();
    return { ok: true };
}

function start_character(name, options) {
    if (!name_pattern.test(name || "")) return Promise.resolve({ ok: false, reason: "invalid_name" });
    var region = String((options && options.region) || config.region).trim();
    var server = String((options && options.server) || config.server).trim();
    if (!realm_pattern.test(region) || !realm_pattern.test(server)) {
        return Promise.resolve({ ok: false, reason: "invalid_realm" });
    }
    var code_slot = options && options.code_slot !== undefined ? String(options.code_slot).trim() : config.code_slot;
    if (code_slot.length > 64) return Promise.resolve({ ok: false, reason: "invalid_code_slot" });
    return enqueue(function () {
        if (lent[name]) return { ok: true, already: true };
        return open_tab(name, region, server, code_slot);
    });
}

function stop_character(name) {
    if (!name_pattern.test(name || "")) return Promise.resolve({ ok: false, reason: "invalid_name" });
    return enqueue(function () {
        delete lent[name];
        return close_tab(name);
    });
}

async function read_origin_cookies() {
    if (!browser || browser.closed) return [];
    try {
        var host = new URL(config.origin).hostname;
        var res = await browser.send("Storage.getCookies", {}, null, 5000);
        return (res.cookies || []).filter(function (c) {
            var d = String(c.domain || "").replace(/^\./, "");
            return d === host || host.endsWith("." + d);
        }).map(function (c) {
            var out = {
                name: c.name,
                value: c.value,
                domain: c.domain,
                path: c.path || "/",
                secure: !!c.secure,
                httpOnly: !!c.httpOnly
            };
            if (c.sameSite) out.sameSite = c.sameSite;
            if (typeof c.expires === "number" && c.expires > 0) out.expires = c.expires;
            return out;
        });
    } catch (error) {
        return [];
    }
}

function lend(name) {
    return enqueue(async function () {
        var tab = tabs[name];
        if (!tab) return { ok: false, reason: "not_running_headless" };
        var where = { region: tab.region, server: tab.server };
        if (browser && !browser.closed && tab.session_id) {
            try {
                var reply = await browser.send("Runtime.evaluate", { expression: "location.pathname", returnByValue: true }, tab.session_id, 5000);
                var parsed = server_of_path(reply.result && reply.result.value);
                if (parsed) where = parsed;
            } catch (error) {
                // Fall back to configured server.
            }
        }
        var cookies = await read_origin_cookies();
        lent[name] = { region: where.region, server: where.server, code_slot: tab.code_slot };
        await close_tab(name);
        return { ok: true, region: where.region, server: where.server, code_slot: lent[name].code_slot, cookies: cookies };
    });
}

function reclaim(name, server_override) {
    return enqueue(async function () {
        var saved = lent[name];
        if (!saved) return { ok: false, reason: "not_lent" };
        delete lent[name];
        var region = (server_override && server_override.region) || saved.region;
        var server = (server_override && server_override.server) || saved.server;
        return open_tab(name, region, server, saved.code_slot);
    });
}

function drop_lent(name) {
    delete lent[name];
}

function status() {
    var list = Object.create(null);
    Object.keys(tabs).forEach(function (name) {
        var t = tabs[name];
        list[name] = { mode: "headless", state: t.state, detail: t.detail || "", region: t.region, server: t.server, code_slot: t.code_slot };
    });
    return {
        running: !!(browser && !browser.closed),
        characters: list
    };
}

function stop_all() {
    stop_poll();
    tabs = Object.create(null);
    lent = Object.create(null);
    if (browser) {
        browser.kill();
        browser = null;
    }
}

process.on("exit", function () {
    if (browser) browser.kill();
});

module.exports = {
    start_character: start_character,
    stop_character: stop_character,
    lend: lend,
    reclaim: reclaim,
    drop_lent: drop_lent,
    status: status,
    stop_all: stop_all,
    game_url: game_url,
    launch_options: launch_options,
    keep_options_script: keep_options_script,
    server_of_path: server_of_path,
    snapshot_expression: snapshot_expression,
    classify_snapshot: classify_snapshot,
    read_origin_cookies: read_origin_cookies
};
