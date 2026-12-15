var fs = require("fs");
var os = require("os");
var path = require("path");

var data_dir = path.join(__dirname, "data");

var local = {};
try {
    local = JSON.parse(fs.readFileSync(path.join(__dirname, "config.local.json"), "utf8"));
} catch (error) {
    // Optional local overrides.
}

function cli_value(flag) {
    var index = process.argv.indexOf(flag);
    return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : "";
}

var browser_presets = {
    win32: {
        edge: ["Microsoft\\Edge\\Application\\msedge.exe"],
        chrome: ["Google\\Chrome\\Application\\chrome.exe"],
        brave: ["BraveSoftware\\Brave-Browser\\Application\\brave.exe"],
        chromium: ["Chromium\\Application\\chrome.exe"]
    },
    darwin: {
        edge: ["Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
        chrome: ["Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
        brave: ["Applications/Brave Browser.app/Contents/MacOS/Brave Browser"],
        chromium: ["Applications/Chromium.app/Contents/MacOS/Chromium"]
    },
    linux: {
        edge: ["microsoft-edge", "microsoft-edge-stable"],
        chrome: ["google-chrome", "google-chrome-stable"],
        brave: ["brave-browser", "brave"],
        chromium: ["chromium", "chromium-browser"]
    }
};

var config = {
    port: Number(cli_value("--port") || process.env.PORT || local.port) || 3456,
    host: process.env.HOST || local.host || "127.0.0.1",
    origin: process.env.AL_ORIGIN || local.origin || "https://adventure.land",
    region: process.env.AL_REGION || local.region || "US",
    server: process.env.AL_SERVER || local.server || "I",
    code_slot: process.env.AL_CODE_SLOT || local.code_slot || "",
    browser: cli_value("--browser") || process.env.BROWSER || local.browser || "",
    data_dir: data_dir,
    headless_profile: path.join(data_dir, "headless_profile"),
    takeover_profile: path.join(data_dir, "takeover_profile"),
    check_ms: 4000
};

function find_browser() {
    var wanted = String(config.browser || "").trim();
    var platform = process.platform === "win32" ? "win32" : (process.platform === "darwin" ? "darwin" : "linux");
    var presets = browser_presets[platform];

    if (wanted && !presets[wanted.toLowerCase()]) {
        if (fs.existsSync(wanted)) return wanted;
        throw new Error("Browser executable not found: " + wanted);
    }

    var roots = platform === "win32"
        ? [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean)
        : platform === "darwin"
            ? ["/", os.homedir()]
            : String(process.env.PATH || "/usr/local/bin:/usr/bin:/bin").split(path.delimiter).filter(Boolean);

    var order = wanted ? [wanted.toLowerCase()] : ["edge", "chrome", "brave", "chromium"];
    for (var o = 0; o < order.length; o++) {
        var candidates = presets[order[o]] || [];
        for (var c = 0; c < candidates.length; c++) {
            for (var r = 0; r < roots.length; r++) {
                var full = path.join(roots[r], candidates[c]);
                if (fs.existsSync(full)) return full;
            }
        }
    }
    throw new Error("No supported Chromium browser found. Set BROWSER or pass --browser <edge|chrome|brave|chromium|path>.");
}

function common_flags(profile_dir) {
    return [
        "--user-data-dir=" + profile_dir,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
        "--mute-audio",
        "--window-size=1280,800",
        "--autoplay-policy=no-user-gesture-required",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--disable-features=CalculateNativeWinOcclusion,Translate,BackForwardCache,IntensiveWakeUpThrottling,FreezeBackgroundTabs,PageLifecycleFreezing"
    ];
}

module.exports = {
    config: config,
    find_browser: find_browser,
    common_flags: common_flags
};
