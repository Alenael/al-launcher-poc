var fs = require("fs");
var path = require("path");
var http = require("http");
var https = require("https");
var cfg = require("./config");
var cdp = require("./cdp");

var config = cfg.config;
var state_file = path.join(config.data_dir, "login_state.json");

var logged_in = false;
var cached_characters = [];
var active = null;
var refresh_promise = null;

function normalize_characters(list) {
    if (!Array.isArray(list)) return [];
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (!c || !c.name) continue;
        var name = String(c.name).trim();
        if (!name || seen[name]) continue;
        seen[name] = true;
        out.push({
            name: name,
            type: String(c.type || c.class || ""),
            level: Number(c.level) || 0
        });
    }
    return out;
}

function load() {
    try {
        var data = JSON.parse(fs.readFileSync(state_file, "utf8"));
        logged_in = !!data.logged_in;
        cached_characters = normalize_characters(data.characters);
    } catch (error) {
        // Not saved yet.
    }
}

function save() {
    try {
        fs.mkdirSync(config.data_dir, { recursive: true });
        fs.writeFileSync(state_file, JSON.stringify({
            logged_in: logged_in,
            characters: cached_characters
        }, null, 2));
    } catch (error) {
        // Ignore write errors.
    }
}

load();

function mark(ok) {
    if (logged_in === !!ok) return;
    logged_in = !!ok;
    if (!logged_in) cached_characters = [];
    save();
}

async function read_cookies_from_conn(conn) {
    if (!conn || conn.closed) return [];
    try {
        var host = new URL(config.origin).hostname;
        var res = await conn.send("Storage.getCookies", {}, null, 5000);
        return (res.cookies || []).filter(function (c) {
            var d = String(c.domain || "").replace(/^\./, "");
            return d === host || host.endsWith("." + d);
        });
    } catch (error) {
        return [];
    }
}

function fetch_servers_and_characters(cookies) {
    return new Promise(function (resolve, reject) {
        var cookie_header = (cookies || []).map(function (c) { return c.name + "=" + c.value; }).join("; ");
        if (!cookie_header) return resolve({ ok: false, reason: "not_logged_in" });
        var target;
        try {
            target = new URL("/api/servers_and_characters", config.origin);
        } catch (error) {
            return reject(error);
        }
        var transport = target.protocol === "http:" ? http : https;
        var settled = false;
        function finish(result) {
            if (settled) return;
            settled = true;
            resolve(result);
        }
        var body = "{}";
        var req = transport.request(target, {
            method: "POST",
            headers: {
                "Cookie": cookie_header,
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": Buffer.byteLength(body)
            },
            timeout: 8000
        }, function (res) {
            var chunks = [];
            res.on("data", function (chunk) { chunks.push(chunk); });
            res.on("end", function () {
                try {
                    var parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                    if (parsed && parsed.failed) {
                        return finish({ ok: false, reason: parsed.reason || "not_logged_in" });
                    }
                    var list = null;
                    if (parsed && Array.isArray(parsed.characters)) {
                        list = parsed.characters;
                    } else if (parsed && Array.isArray(parsed.infs)) {
                        var inf = parsed.infs.find(function (item) { return item && Array.isArray(item.characters); });
                        if (inf) list = inf.characters;
                    } else if (Array.isArray(parsed)) {
                        var entry = parsed.find(function (item) { return item && Array.isArray(item.characters); });
                        if (entry) list = entry.characters;
                    }
                    if (!list) {
                        return finish({ ok: false, reason: "unexpected_response" });
                    }
                    finish({ ok: true, characters: normalize_characters(list) });
                } catch (error) {
                    finish({ ok: false, reason: "invalid_response" });
                }
            });
        });
        req.on("timeout", function () { req.destroy(); finish({ ok: false, reason: "timeout" }); });
        req.on("error", function (err) { finish({ ok: false, reason: err.message }); });
        req.write(body);
        req.end();
    });
}

async function read_profile_cookies_once() {
    fs.mkdirSync(config.headless_profile, { recursive: true });
    var conn = await cdp.launch(cfg.find_browser(), cfg.common_flags(config.headless_profile).concat(["--headless=new", "--disable-gpu", "about:blank"]));
    try {
        return await read_cookies_from_conn(conn);
    } finally {
        conn.kill();
    }
}

function refresh_characters(get_headless_cookies) {
    if (refresh_promise) return refresh_promise;
    refresh_promise = (async function () {
        var cookies = [];
        if (active && active.conn && !active.conn.closed) {
            cookies = await read_cookies_from_conn(active.conn);
        } else if (typeof get_headless_cookies === "function") {
            var from_headless = await get_headless_cookies();
            cookies = from_headless === null ? await read_profile_cookies_once() : from_headless;
        } else {
            cookies = await read_profile_cookies_once();
        }
        var result = await fetch_servers_and_characters(cookies);
        if (result.ok) {
            logged_in = true;
            cached_characters = result.characters;
            save();
            return { ok: true, characters: cached_characters };
        }
        if (result.reason === "not_logged_in") {
            mark(false);
        }
        return result;
    })().finally(function () {
        refresh_promise = null;
    });
    return refresh_promise;
}

function when_idle() {
    return refresh_promise ? refresh_promise.catch(function () { }) : Promise.resolve();
}

async function check_browser_logged_in(conn) {
    var targets = ((await conn.send("Target.getTargets", {}, null, 3000)).targetInfos || []).filter(function (t) {
        return t.type === "page" && t.url && t.url.indexOf(config.origin) === 0;
    });
    for (var i = 0; i < targets.length; i++) {
        var session = null;
        try {
            session = (await conn.send("Target.attachToTarget", { targetId: targets[i].targetId, flatten: true }, null, 3000)).sessionId;
            var reply = await conn.send("Runtime.evaluate", {
                expression: "typeof user_id !== 'undefined' ? String(user_id || '') : ''",
                returnByValue: true
            }, session, 3000);
            if (reply.result && reply.result.value) return true;
        } catch (error) {
            // Page still loading or closed.
        } finally {
            if (session) conn.send("Target.detachFromTarget", { sessionId: session }, null, 2000).catch(function () { });
        }
    }
    return false;
}

async function start() {
    if (active) return { ok: true, already: true };

    fs.mkdirSync(config.headless_profile, { recursive: true });
    var conn = await cdp.launch(cfg.find_browser(), cfg.common_flags(config.headless_profile).concat([config.origin + "/"]));
    var session = { conn: conn, detected: false, timer: null };
    active = session;

    session.timer = setInterval(function () {
        if (active !== session || conn.closed || session.detected) return;
        check_browser_logged_in(conn).then(function (ok) {
            if (ok && !session.detected) {
                session.detected = true;
                if (session.timer) {
                    clearInterval(session.timer);
                    session.timer = null;
                }
                mark(true);
                refresh_characters().catch(function () { });
            }
        }).catch(function () { });
    }, 1500);

    conn.on(function (message) {
        if (message.method !== "Connection.closed") return;
        if (session.timer) clearInterval(session.timer);
        if (active === session) active = null;
        if (session.detected) mark(true);
    });

    return { ok: true };
}

function is_open() {
    return !!active;
}

function status() {
    return {
        logged_in: logged_in,
        logging_in: !!active,
        characters: cached_characters
    };
}

function stop_all() {
    if (!active) return;
    var s = active;
    active = null;
    if (s.timer) clearInterval(s.timer);
    s.conn.kill();
}

process.on("exit", stop_all);

module.exports = {
    start: start,
    mark: mark,
    is_open: is_open,
    status: status,
    refresh_characters: refresh_characters,
    when_idle: when_idle,
    stop_all: stop_all
};
