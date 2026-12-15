var fs = require("fs");
var child_process = require("child_process");
var cfg = require("./config");
var cdp = require("./cdp");
var headless = require("./headless");
var login = require("./login");

var config = cfg.config;
var name_pattern = /^[A-Za-z0-9_]{1,32}$/;
var shown_bounds = { left: 80, top: 60, width: 1280, height: 800 };

var browser = null;
var pages = Object.create(null);
var watch_timer = null;
var stopping = false;
var queue = Promise.resolve();

// Runs requestAnimationFrame on a 16ms timer while minimized so the game loop stays active without canvas rendering.
var hidden_loop_script = "(function(){if(window.top!==window||window.takeover_loop)return;window.takeover_loop=true;" +
    "var raf=window.requestAnimationFrame.bind(window);var pending=[];" +
    "window.requestAnimationFrame=function(cb){var done=false;var run=function(t){if(done)return;done=true;var i=pending.indexOf(run);if(i>=0)pending.splice(i,1);cb(t)};" +
    "if(document.hidden)return setTimeout(function(){run(performance.now())},16);pending.push(run);return raf(run)};" +
    "document.addEventListener('visibilitychange',function(){if(!document.hidden)return;pending.splice(0).forEach(function(run){" +
    "setTimeout(function(){run(performance.now())},16)})})})();";

// Intercepts window close (X) via beforeunload so CDP can cancel the close and minimize to semi-headless instead.
var intercept_close_script = "(function(){if(window.top!==window||window.takeover_close_guard)return;window.takeover_close_guard=true;" +
    "window.addEventListener('beforeunload',function(e){e.preventDefault();e.returnValue='';});})();";

function enqueue(job) {
    var run = queue.then(job);
    queue = run.catch(function () { return null; });
    return run;
}

function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function marker_url(marker) {
    return config.origin + "/robots.txt#takeover-" + marker;
}

function spawn_app_window(url) {
    var child = child_process.spawn(cfg.find_browser(), ["--user-data-dir=" + config.takeover_profile, "--app=" + url], {
        stdio: "ignore",
        detached: true
    });
    child.unref();
}

function page_by_target(target_id) {
    var names = Object.keys(pages);
    for (var i = 0; i < names.length; i++) {
        if (pages[names[i]].target_id === target_id) return pages[names[i]];
    }
    return null;
}

function page_by_session(session_id) {
    var names = Object.keys(pages);
    for (var i = 0; i < names.length; i++) {
        if (pages[names[i]].session_id === session_id) return pages[names[i]];
    }
    return null;
}

function prime_close_guard(page) {
    if (!browser || browser.closed || !page || !page.session_id) return;
    browser.send("Runtime.evaluate", { expression: "1", userGesture: true }, page.session_id, 3000).catch(function () { });
}

async function evaluate(page, expression) {
    var reply = await browser.send("Runtime.evaluate", { expression: expression, returnByValue: true }, page.session_id, 8000);
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.text || "eval failed");
    return reply.result.value;
}

function shut_browser() {
    if (watch_timer) {
        clearInterval(watch_timer);
        watch_timer = null;
    }
    if (browser) {
        var closing = browser;
        browser = null;
        closing.kill();
    }
}

function browser_closed(closed) {
    if (browser !== closed) return;
    browser = null;
    if (watch_timer) {
        clearInterval(watch_timer);
        watch_timer = null;
    }
    var names = Object.keys(pages);
    pages = Object.create(null);
    if (stopping || !names.length) return;
    names.forEach(function (name) {
        enqueue(function () {
            return sleep(2000).then(function () { return headless.reclaim(name); });
        });
    });
}

async function ensure_browser() {
    if (browser && !browser.closed) return browser;
    fs.mkdirSync(config.takeover_profile, { recursive: true });
    var args = cfg.common_flags(config.takeover_profile).concat(["--app=" + marker_url("start")]);
    var launched = await cdp.launch(cfg.find_browser(), args);
    var started = Date.now();
    var initial = [];
    while (!launched.closed && Date.now() - started < 15000) {
        try {
            initial = ((await launched.send("Target.getTargets", {}, null, 3000)).targetInfos || []).filter(function (t) { return t.type === "page"; });
            if (initial.length) break;
        } catch (error) {
            // Still starting.
        }
        await sleep(250);
    }
    if (launched.closed) throw new Error("Takeover browser closed immediately. Is another window using the takeover profile?");
    browser = launched;
    browser.initial_targets = initial.map(function (t) { return t.targetId; });
    for (var i = 0; i < initial.length; i++) {
        var win = await launched.send("Browser.getWindowForTarget", { targetId: initial[i].targetId }).catch(function () { return null; });
        if (win) await launched.send("Browser.setWindowBounds", { windowId: win.windowId, bounds: { windowState: "minimized" } }).catch(function () { });
    }
    browser.on(function (message) {
        if (message.method === "Connection.closed") return browser_closed(launched);
        if (browser !== launched) return;
        if (message.method === "Page.frameRequestedNavigation" && message.sessionId) {
            var nav_page = page_by_session(message.sessionId);
            if (nav_page) nav_page.navigating_at = Date.now();
        }
        if (message.method === "Page.loadEventFired" && message.sessionId) {
            var loaded_page = page_by_session(message.sessionId);
            if (loaded_page) prime_close_guard(loaded_page);
        }
        if (message.method === "Page.javascriptDialogOpening" && message.sessionId) {
            var dlg_page = page_by_session(message.sessionId);
            var is_beforeunload = message.params && message.params.type === "beforeunload";
            var is_navigating = dlg_page && (Date.now() - (dlg_page.navigating_at || 0) < 1500);
            if (is_beforeunload && dlg_page && !dlg_page.preparing && !dlg_page.releasing && !is_navigating) {
                browser.send("Page.handleJavaScriptDialog", { accept: false }, message.sessionId).then(function () {
                    if (pages[dlg_page.name] !== dlg_page || dlg_page.releasing) return;
                    dlg_page.mode = "hidden";
                    return apply_mode(dlg_page);
                }).catch(function () { });
            } else {
                browser.send("Page.handleJavaScriptDialog", { accept: true }, message.sessionId).catch(function () { });
            }
        }
        if (message.method === "Target.targetDestroyed" && !stopping) {
            var closed = page_by_target(message.params && message.params.targetId);
            if (closed && !closed.releasing) {
                give_back(closed.name);
            }
        }
    });
    await browser.send("Target.setDiscoverTargets", { discover: true });
    if (!watch_timer) watch_timer = setInterval(watch, 3000);
    return browser;
}

async function open_app_window(url) {
    if (!browser || browser.closed) throw new Error("Takeover browser is not running");
    spawn_app_window(url);
    var started = Date.now();
    while (browser && !browser.closed && Date.now() - started < 15000) {
        var targets = ((await browser.send("Target.getTargets")).targetInfos || []).filter(function (t) {
            return t.type === "page" && t.url === url;
        });
        if (targets.length) return targets[0].targetId;
        await sleep(100);
    }
    throw new Error("Timed out waiting for app window");
}

function close_start_window() {
    if (!browser || !browser.initial_targets) return;
    browser.initial_targets.splice(0).forEach(function (target_id) {
        browser.send("Target.closeTarget", { targetId: target_id }).catch(function () { });
    });
}

async function apply_mode(page) {
    if (!browser || browser.closed) return;
    if (page.mode === "hidden") {
        await browser.send("Browser.setWindowBounds", { windowId: page.window_id, bounds: { windowState: "minimized" } }).catch(function () { });
        return;
    }
    await browser.send("Browser.setWindowBounds", { windowId: page.window_id, bounds: { windowState: "normal" } }).catch(function () { });
    await browser.send("Page.bringToFront", {}, page.session_id).catch(function () { });
}

function watch() {
    if (!browser || browser.closed) return;
    Object.keys(pages).forEach(function (name) {
        var page = pages[name];
        if (!page || !page.window_id || page.preparing) return;
        browser.send("Browser.getWindowBounds", { windowId: page.window_id }, null, 4000).then(function (reply) {
            if (!reply.bounds || pages[name] !== page || page.preparing) return;
            page.mode = reply.bounds.windowState === "minimized" ? "hidden" : "shown";
        }).catch(function () { });
        evaluate(page, headless.snapshot_expression).then(function (text) {
            if (pages[name] !== page) return;
            var info = headless.classify_snapshot(JSON.parse(text));
            page.state = info.state;
            page.detail = info.detail;
            if (page.state === "needs_login") login.mark(false);
        }).catch(function () {
            if (pages[name] === page) {
                page.state = "unresponsive";
                page.detail = "";
            }
        });
    });
}

async function take_now(name) {
    if (pages[name]) {
        pages[name].mode = "shown";
        await apply_mode(pages[name]);
        return { ok: true, already: true };
    }
    var lent = await headless.lend(name);
    if (!lent.ok) return lent;

    var page = null;
    try {
        await ensure_browser();
        if (lent.cookies && lent.cookies.length) {
            await browser.send("Storage.setCookies", { cookies: lent.cookies }, null, 5000).catch(function () { });
        }
        var target_id = await open_app_window(marker_url(name));
        var session_id = (await browser.send("Target.attachToTarget", { targetId: target_id, flatten: true })).sessionId;
        var win = await browser.send("Browser.getWindowForTarget", { targetId: target_id });
        page = {
            name: name,
            region: lent.region,
            server: lent.server,
            code_slot: lent.code_slot,
            target_id: target_id,
            session_id: session_id,
            window_id: win.windowId,
            mode: "shown",
            state: "loading",
            preparing: true,
            releasing: false
        };
        pages[name] = page;
        close_start_window();

        await browser.send("Page.enable", {}, session_id);
        await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: hidden_loop_script }, session_id);
        await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: intercept_close_script }, session_id);
        await browser.send("Page.addScriptToEvaluateOnNewDocument", {
            source: headless.keep_options_script(headless.launch_options(lent.code_slot, true))
        }, session_id);

        await sleep(2500);
        await browser.send("Page.navigate", {
            url: headless.game_url(name, lent.region, lent.server, lent.code_slot, true)
        }, session_id, 30000);

        await browser.send("Browser.setWindowBounds", { windowId: page.window_id, bounds: { windowState: "normal" } }).catch(function () { });
        await browser.send("Browser.setWindowBounds", { windowId: page.window_id, bounds: shown_bounds }).catch(function () { });
        await browser.send("Page.bringToFront", {}, session_id).catch(function () { });
        prime_close_guard(page);
        page.preparing = false;
        return { ok: true };
    } catch (error) {
        if (page) {
            delete pages[name];
            page.releasing = true;
            if (browser && !browser.closed) {
                if (!Object.keys(pages).length) shut_browser();
                else await browser.send("Target.closeTarget", { targetId: page.target_id }).catch(function () { });
            }
        }
        await sleep(2000);
        await headless.reclaim(name);
        return { ok: false, reason: error.message };
    }
}

async function give_back_now(name) {
    var page = pages[name];
    if (!page) return { ok: false, reason: "not_taken_over" };
    var server = null;
    try {
        var pathname = await evaluate(page, "location.pathname");
        server = headless.server_of_path(pathname);
    } catch (error) {
        // Fall back to saved server.
    }
    delete pages[name];
    page.releasing = true;
    if (browser && !browser.closed) {
        if (!Object.keys(pages).length) shut_browser();
        else await browser.send("Target.closeTarget", { targetId: page.target_id }).catch(function () { });
    }
    await sleep(2000);
    await headless.reclaim(name, server);
    return { ok: true };
}

function give_back(name) {
    return enqueue(function () { return give_back_now(name); });
}

function stop_character(name) {
    if (!name_pattern.test(name || "")) return Promise.resolve({ ok: false, reason: "invalid_name" });
    return enqueue(async function () {
        var page = pages[name];
        if (!page) return { ok: false, reason: "not_taken_over" };
        delete pages[name];
        page.releasing = true;
        headless.drop_lent(name);
        if (browser && !browser.closed) {
            if (!Object.keys(pages).length) shut_browser();
            else await browser.send("Target.closeTarget", { targetId: page.target_id }).catch(function () { });
        }
        return { ok: true };
    });
}

function command(action, name) {
    if (!name_pattern.test(name || "")) return Promise.resolve({ ok: false, reason: "invalid_name" });
    if (action === "take") return enqueue(function () { return take_now(name); });
    if (action === "give_back") return give_back(name);
    if (action === "show" || action === "hide") {
        return enqueue(async function () {
            var page = pages[name];
            if (!page) return { ok: false, reason: "not_taken_over" };
            page.mode = action === "hide" ? "hidden" : "shown";
            await apply_mode(page);
            return { ok: true, mode: page.mode };
        });
    }
    return Promise.resolve({ ok: false, reason: "unknown_action" });
}

function status() {
    var list = Object.create(null);
    Object.keys(pages).forEach(function (name) {
        var p = pages[name];
        list[name] = { mode: p.mode, state: p.state, detail: p.detail || "", region: p.region, server: p.server, code_slot: p.code_slot };
    });
    return {
        running: !!(browser && !browser.closed),
        characters: list
    };
}

function stop_all() {
    stopping = true;
    pages = Object.create(null);
    shut_browser();
}

process.on("exit", function () {
    if (browser) browser.kill();
});

module.exports = {
    command: command,
    stop_character: stop_character,
    status: status,
    stop_all: stop_all
};
