var child_process = require("child_process");

function launch(executable, args) {
    return new Promise(function (resolve, reject) {
        var is_headless = args.indexOf("--headless=new") !== -1;
        var child = child_process.spawn(executable, args.concat(["--remote-debugging-pipe"]), {
            stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
            windowsHide: is_headless
        });
        var connection = {
            child: child,
            pid: child.pid,
            closed: false,
            next_id: 1,
            pending: {},
            listeners: [],
            buffer: "",

            on: function (listener) {
                connection.listeners.push(listener);
            },

            send: function (method, params, session_id, timeout_ms) {
                return new Promise(function (resolve_send, reject_send) {
                    if (connection.closed) return reject_send(new Error("Browser connection closed"));
                    var id = connection.next_id++;
                    var message = { id: id, method: method, params: params || {} };
                    if (session_id) message.sessionId = session_id;
                    var timer = setTimeout(function () {
                        delete connection.pending[id];
                        reject_send(new Error(method + " timed out"));
                    }, timeout_ms || 15000);
                    connection.pending[id] = { resolve: resolve_send, reject: reject_send, timer: timer };
                    try {
                        child.stdio[3].write(JSON.stringify(message) + "\0");
                    } catch (error) {
                        clearTimeout(timer);
                        delete connection.pending[id];
                        reject_send(error);
                    }
                });
            },

            kill: function () {
                kill_tree(child.pid);
            }
        };

        function handle(message) {
            if (message.id && connection.pending[message.id]) {
                var entry = connection.pending[message.id];
                delete connection.pending[message.id];
                clearTimeout(entry.timer);
                if (message.error) entry.reject(new Error(message.error.message || "DevTools error"));
                else entry.resolve(message.result || {});
                return;
            }
            if (message.method) connection.listeners.slice().forEach(function (listener) { listener(message); });
        }

        function close(reason) {
            if (connection.closed) return;
            connection.closed = true;
            Object.keys(connection.pending).forEach(function (id) {
                var entry = connection.pending[id];
                clearTimeout(entry.timer);
                entry.reject(new Error("Browser closed: " + reason));
            });
            connection.pending = {};
            connection.listeners.slice().forEach(function (listener) {
                listener({ method: "Connection.closed", params: { reason: reason } });
            });
        }

        child.stdio[4].setEncoding("utf8");
        child.stdio[4].on("data", function (chunk) {
            connection.buffer += chunk;
            var end;
            while ((end = connection.buffer.indexOf("\0")) !== -1) {
                var text = connection.buffer.slice(0, end);
                connection.buffer = connection.buffer.slice(end + 1);
                if (!text) continue;
                try {
                    handle(JSON.parse(text));
                } catch (error) {
                    // Ignore malformed frames.
                }
            }
        });
        child.stdio[3].on("error", function () { });
        child.stdio[4].on("error", function () { });
        child.on("error", function (error) {
            close(error.message);
            reject(error);
        });
        child.on("exit", function (code) { close("exit " + code); });
        child.on("spawn", function () { resolve(connection); });
    });
}

function kill_tree(pid) {
    if (!pid) return;
    try {
        if (process.platform === "win32") {
            child_process.execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        } else {
            process.kill(pid, "SIGTERM");
        }
    } catch (error) {
        // Already exited.
    }
}

module.exports = { launch: launch, kill_tree: kill_tree };
