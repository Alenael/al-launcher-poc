var http = require("http");
var https = require("https");
var fs = require("fs");
var path = require("path");
var child_process = require("child_process");
var cfg = require("./config");
var headless = require("./headless");
var takeover = require("./takeover");
var login = require("./login");
var stats = require("./stats");

var config = cfg.config;
var index_path = path.join(__dirname, "public", "index.html");
var bound_port = config.port;

var fallback_realms = [
    { region: "US", server: "I", pvp: false, gameplay: "normal" },
    { region: "US", server: "II", pvp: false, gameplay: "normal" },
    { region: "US", server: "III", pvp: false, gameplay: "normal" },
    { region: "US", server: "IV", pvp: false, gameplay: "normal" },
    { region: "US", server: "V", pvp: false, gameplay: "normal" },
    { region: "US", server: "PVP", pvp: true, gameplay: "normal" },
    { region: "EU", server: "I", pvp: false, gameplay: "normal" },
    { region: "EU", server: "II", pvp: false, gameplay: "normal" },
    { region: "EU", server: "III", pvp: false, gameplay: "normal" },
    { region: "EU", server: "IV", pvp: false, gameplay: "normal" },
    { region: "EU", server: "PVP", pvp: true, gameplay: "normal" },
    { region: "ASIA", server: "I", pvp: false, gameplay: "normal" },
    { region: "ASIA", server: "II", pvp: false, gameplay: "normal" }
];
var realms_cache = { at: 0, list: null };
var realms_ttl_ms = 5 * 60 * 1000;

function roman_rank(name) {
    var order = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];
    var idx = order.indexOf(String(name || "").toUpperCase());
    return idx === -1 ? 999 : idx;
}

function sort_realms(list) {
    var region_order = { US: 0, EU: 1, ASIA: 2 };
    return list.slice().sort(function (a, b) {
        var ra = region_order.hasOwnProperty(a.region) ? region_order[a.region] : 99;
        var rb = region_order.hasOwnProperty(b.region) ? region_order[b.region] : 99;
        if (ra !== rb) return ra - rb;
        if (a.region !== b.region) return a.region.localeCompare(b.region);
        if (!!a.pvp !== !!b.pvp) return a.pvp ? 1 : -1;
        var na = roman_rank(a.server);
        var nb = roman_rank(b.server);
        if (na !== nb) return na - nb;
        return a.server.localeCompare(b.server);
    });
}

function fetch_realms() {
    if (realms_cache.list && (Date.now() - realms_cache.at) < realms_ttl_ms) {
        return Promise.resolve({ ok: true, live: true, realms: realms_cache.list });
    }
    return new Promise(function (resolve) {
        var target;
        try {
            target = new URL("/api/get_servers", config.origin);
        } catch (error) {
            return resolve({ ok: true, live: false, realms: fallback_realms });
        }
        var transport = target.protocol === "http:" ? http : https;
        var settled = false;
        function finish(result) {
            if (settled) return;
            settled = true;
            resolve(result);
        }
        var req = transport.request(target, {
            method: "POST",
            headers: { "Content-Length": 0 },
            timeout: 5000
        }, function (res) {
            var chunks = [];
            res.on("data", function (chunk) { chunks.push(chunk); });
            res.on("end", function () {
                try {
                    var parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                    if (parsed && Array.isArray(parsed.servers) && parsed.servers.length) {
                        var list = sort_realms(parsed.servers.filter(function (s) {
                            return s && s.region && s.name;
                        }).map(function (s) {
                            return {
                                region: String(s.region),
                                server: String(s.name),
                                pvp: !!s.pvp,
                                gameplay: String(s.gameplay || "normal")
                            };
                        }));
                        if (list.length) {
                            realms_cache = { at: Date.now(), list: list };
                            return finish({ ok: true, live: true, realms: list });
                        }
                    }
                } catch (error) {
                    // Fall back to cached or built-in list.
                }
                finish({ ok: true, live: false, realms: realms_cache.list || fallback_realms });
            });
        });
        req.on("timeout", function () { req.destroy(); finish({ ok: true, live: false, realms: realms_cache.list || fallback_realms }); });
        req.on("error", function () { finish({ ok: true, live: false, realms: realms_cache.list || fallback_realms }); });
        req.end();
    });
}

function allowed_hosts() {
    var hosts = [String(config.host).toLowerCase() + ":" + bound_port];
    if (config.host === "127.0.0.1") hosts.push("localhost:" + bound_port);
    else if (config.host === "localhost") hosts.push("127.0.0.1:" + bound_port);
    return hosts;
}

function is_local_request(request) {
    var hosts = allowed_hosts();
    var host = String(request.headers.host || "").toLowerCase();
    if (!host || hosts.indexOf(host) === -1) return false;
    var origin = request.headers.origin;
    if (origin) {
        var allowed_origins = hosts.map(function (h) { return "http://" + h; });
        if (allowed_origins.indexOf(String(origin).toLowerCase()) === -1) return false;
    }
    return true;
}

function read_json(request) {
    return new Promise(function (resolve, reject) {
        var chunks = [];
        var bytes = 0;
        var failed = false;
        request.on("data", function (chunk) {
            if (failed) return;
            bytes += chunk.length;
            if (bytes > 65536) {
                failed = true;
                request.destroy();
                reject(new Error("Body too large"));
                return;
            }
            chunks.push(chunk);
        });
        request.on("end", function () {
            if (failed) return;
            if (!chunks.length) return resolve({});
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch (error) {
                reject(new Error("Invalid JSON"));
            }
        });
        request.on("error", function (error) {
            if (!failed) reject(error);
        });
    });
}

function send_json(response, status_code, data) {
    var body = JSON.stringify(data);
    response.writeHead(status_code, { "Content-Type": "application/json; charset=utf-8" });
    response.end(body);
}

function combined_status() {
    var h = headless.status();
    var t = takeover.status();
    var characters = {};
    Object.keys(h.characters).forEach(function (name) { characters[name] = h.characters[name]; });
    Object.keys(t.characters).forEach(function (name) { characters[name] = t.characters[name]; });
    var browser_path = "";
    try {
        browser_path = cfg.find_browser();
    } catch (error) {
        browser_path = "not found: " + error.message;
    }
    return {
        browser: path.basename(browser_path),
        defaults: { region: config.region, server: config.server, code_slot: config.code_slot },
        headless_running: h.running,
        takeover_running: t.running,
        stats: stats.current(),
        login: login.status(),
        characters: characters
    };
}

async function handle(request, response) {
    if (!is_local_request(request)) {
        send_json(response, 403, { ok: false, reason: "forbidden" });
        return;
    }

    var url = request.url.split("?")[0];

    if (request.method === "GET" && (url === "/" || url === "/index.html")) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(fs.readFileSync(index_path));
        return;
    }

    if (request.method === "GET" && url === "/api/status") {
        send_json(response, 200, combined_status());
        return;
    }

    if (request.method === "GET" && url === "/api/realms") {
        send_json(response, 200, await fetch_realms());
        return;
    }

    if (request.method === "POST") {
        var content_type = String(request.headers["content-type"] || "").toLowerCase();
        if (content_type.indexOf("application/json") !== 0) {
            send_json(response, 415, { ok: false, reason: "json_required" });
            return;
        }
        var body;
        try {
            body = await read_json(request);
        } catch (error) {
            send_json(response, 400, { ok: false, reason: error.message });
            return;
        }

        if (url === "/api/character/start") {
            if (login.is_open()) {
                send_json(response, 409, { ok: false, reason: "close_login_window_first" });
                return;
            }
            await login.when_idle();
            var started = await headless.start_character(body.name, {
                region: body.region,
                server: body.server,
                code_slot: body.code_slot
            });
            send_json(response, started.ok ? 200 : 400, started);
            return;
        }

        if (url === "/api/characters/refresh") {
            var refreshed = await login.refresh_characters(function () {
                if (!headless.status().running) return Promise.resolve(null);
                return headless.read_origin_cookies();
            });
            send_json(response, refreshed.ok ? 200 : 400, refreshed);
            return;
        }

        if (url === "/api/character/stop") {
            var name = body.name;
            var t_status = takeover.status();
            var stopped = Object.prototype.hasOwnProperty.call(t_status.characters, name)
                ? await takeover.stop_character(name)
                : await headless.stop_character(name);
            send_json(response, stopped.ok ? 200 : 400, stopped);
            return;
        }

        if (url === "/api/takeover") {
            var result = await takeover.command(body.action, body.name);
            send_json(response, result.ok ? 200 : 400, result);
            return;
        }

        if (url === "/api/login") {
            if (headless.status().running) {
                send_json(response, 409, { ok: false, reason: "stop_headless_characters_before_login" });
                return;
            }
            await login.when_idle();
            var started_login = await login.start();
            send_json(response, started_login.ok ? 200 : 400, started_login);
            return;
        }

        if (url === "/api/restart") {
            response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Connection": "close" });
            response.end(JSON.stringify({ ok: true }));
            restart_server();
            return;
        }
    }

    send_json(response, 404, { ok: false, reason: "not_found" });
}

var server = http.createServer(function (request, response) {
    handle(request, response).catch(function (error) {
        if (!response.headersSent) send_json(response, 500, { ok: false, reason: error.message });
    });
});

function shutdown() {
    stats.stop();
    login.stop_all();
    takeover.stop_all();
    headless.stop_all();
    server.close(function () { process.exit(0); });
    setTimeout(function () { process.exit(0); }, 1000);
}

function restart_server() {
    stats.stop();
    login.stop_all();
    takeover.stop_all();
    headless.stop_all();
    var args = process.argv.slice(1);
    var port_idx = args.indexOf("--port");
    if (port_idx !== -1) args.splice(port_idx, 2);
    args.push("--port", String(bound_port));

    var exited = false;
    function spawn_and_exit() {
        if (exited) return;
        exited = true;
        var child = child_process.spawn(process.execPath, args, {
            cwd: __dirname,
            detached: true,
            stdio: "ignore",
            windowsHide: true
        });
        child.unref();
        process.exit(0);
    }

    server.close(spawn_and_exit);
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    setTimeout(spawn_and_exit, 1000);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function start_listening(port, attempts_left) {
    server.once("error", function (error) {
        if (error.code === "EADDRINUSE" && attempts_left > 0) {
            start_listening(port + 1, attempts_left - 1);
            return;
        }
        console.error("Failed to start server: " + error.message);
        process.exit(1);
    });
    server.listen(port, config.host, function () {
        bound_port = port;
        var browser_name = "not found";
        try { browser_name = path.basename(cfg.find_browser()); } catch (e) { }
        console.log("Launcher listening at http://" + config.host + ":" + port + " (" + browser_name + ")");
    });
}

stats.start(function () {
    return headless.status().running || takeover.status().running;
});

start_listening(config.port, 10);
