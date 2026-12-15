var child_process = require("child_process");
var os = require("os");
var path = require("path");
var cfg = require("./config");

var config = cfg.config;
var cpu_count = Math.max(1, os.cpus().length);
var prev = { headless: {}, takeover: {} };
var prev_at = 0;
var sampling = false;
var latest = {
    headless: { cpu: 0, gpu: 0, mem_mb: 0, procs: 0 },
    takeover: { cpu: 0, gpu: 0, mem_mb: 0, procs: 0 }
};

function empty_stat() {
    return { cpu: 0, gpu: 0, mem_mb: 0, procs: 0 };
}

function compute(before, after, elapsed, gpu_rows) {
    var cpu = 0;
    var mem = 0;
    var procs = 0;
    Object.keys(after).forEach(function (pid) {
        var cur = after[pid];
        if (before[pid] && elapsed > 0) {
            var delta = (cur.cpu - before[pid].cpu) / (elapsed * cpu_count) * 100;
            if (delta > 0) cpu += delta;
        }
        mem += cur.mem || 0;
        procs += 1;
    });
    var by_engine = Object.create(null);
    (gpu_rows || []).forEach(function (g) {
        if (!g || !after[g.pid]) return;
        var key = String(g.eng || "0");
        by_engine[key] = (by_engine[key] || 0) + (Number(g.val) || 0);
    });
    var gpu = 0;
    Object.keys(by_engine).forEach(function (key) {
        if (by_engine[key] > gpu) gpu = by_engine[key];
    });
    if (gpu > 100) gpu = 100;
    return {
        cpu: Math.round(cpu * 10) / 10,
        gpu: Math.round(gpu * 10) / 10,
        mem_mb: Math.round(mem / (1024 * 1024)),
        procs: procs
    };
}

function sample_win32() {
    var exe_name = "";
    try {
        exe_name = path.basename(cfg.find_browser());
    } catch (e) {
        sampling = false;
        return;
    }
    var script = "$ErrorActionPreference='SilentlyContinue';" +
        "$rows=@(Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq $env:AL_EXE -and $_.CommandLine -and $_.CommandLine.Contains($env:AL_DATA) } | ForEach-Object {" +
        "$p=Get-Process -Id $_.ProcessId; if($p){[pscustomobject]@{pid=$_.ProcessId;cmd=$_.CommandLine;cpu=$p.TotalProcessorTime.TotalSeconds;mem=$p.WorkingSet64}} });" +
        "$pids=@{}; foreach($r in $rows){ $pids[[string]$r.pid]=$true };" +
        "$gpu=@(); if($rows.Count -gt 0){" +
        "(Get-Counter '\\GPU Engine(*)\\Utilization Percentage').CounterSamples | ForEach-Object {" +
        "if($_.CookedValue -gt 0 -and $_.InstanceName -match '^pid_(\\d+)_(luid_.+)$'){ if($pids.ContainsKey($matches[1])){ $gpu += [pscustomobject]@{pid=[int]$matches[1];eng=$matches[2];val=$_.CookedValue} } }" +
        "}};" +
        "[pscustomobject]@{rows=$rows;gpu=$gpu} | ConvertTo-Json -Compress -Depth 4";
    var encoded = Buffer.from(script, "utf16le").toString("base64");
    child_process.execFile("powershell.exe", ["-NoProfile", "-EncodedCommand", encoded], {
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 8 * 1024 * 1024,
        env: Object.assign({}, process.env, { AL_EXE: exe_name, AL_DATA: config.data_dir })
    }, function (error, stdout) {
        sampling = false;
        if (error) return;
        var rows = [];
        var gpu_rows = [];
        try {
            var parsed = JSON.parse(String(stdout || "").trim() || "{}");
            if (parsed && parsed.rows) rows = Array.isArray(parsed.rows) ? parsed.rows : [parsed.rows];
            if (parsed && parsed.gpu) gpu_rows = Array.isArray(parsed.gpu) ? parsed.gpu : [parsed.gpu];
        } catch (e) {
            return;
        }
        var now = Date.now();
        var next = { headless: Object.create(null), takeover: Object.create(null) };
        rows.forEach(function (row) {
            if (!row || !row.cmd) return;
            if (row.cmd.indexOf(config.headless_profile) !== -1) next.headless[row.pid] = row;
            else if (row.cmd.indexOf(config.takeover_profile) !== -1) next.takeover[row.pid] = row;
        });
        var elapsed = prev_at ? (now - prev_at) / 1000 : 0;
        latest.headless = compute(prev.headless, next.headless, elapsed, gpu_rows);
        latest.takeover = compute(prev.takeover, next.takeover, elapsed, gpu_rows);
        prev = next;
        prev_at = now;
    });
}

function sample_posix() {
    child_process.execFile("ps", ["-eo", "pid=,rss=,%cpu=,args="], {
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024
    }, function (error, stdout) {
        sampling = false;
        if (error) return;
        var buckets = {
            headless: { cpu: 0, rss_kb: 0, procs: 0 },
            takeover: { cpu: 0, rss_kb: 0, procs: 0 }
        };
        String(stdout || "").split(/\r?\n/).forEach(function (line) {
            var match = /^\s*(\d+)\s+(\d+)\s+([0-9.]+)\s+(.+)$/.exec(line);
            if (!match) return;
            var cmd = match[4];
            var target = null;
            if (cmd.indexOf(config.headless_profile) !== -1) target = buckets.headless;
            else if (cmd.indexOf(config.takeover_profile) !== -1) target = buckets.takeover;
            if (!target) return;
            target.rss_kb += Number(match[2]) || 0;
            target.cpu += (Number(match[3]) || 0) / cpu_count;
            target.procs += 1;
        });
        latest.headless = {
            cpu: Math.round(buckets.headless.cpu * 10) / 10,
            gpu: 0,
            mem_mb: Math.round(buckets.headless.rss_kb / 1024),
            procs: buckets.headless.procs
        };
        latest.takeover = {
            cpu: Math.round(buckets.takeover.cpu * 10) / 10,
            gpu: 0,
            mem_mb: Math.round(buckets.takeover.rss_kb / 1024),
            procs: buckets.takeover.procs
        };
    });
}

function sample_once() {
    if (sampling) return;
    sampling = true;
    if (process.platform === "win32") sample_win32();
    else sample_posix();
}

var timer = null;

function start(is_active_fn) {
    if (timer) return;
    timer = setInterval(function () {
        if (is_active_fn && !is_active_fn()) {
            latest.headless = empty_stat();
            latest.takeover = empty_stat();
            prev = { headless: {}, takeover: {} };
            prev_at = 0;
            return;
        }
        sample_once();
    }, 3000);
}

function stop() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}

function current() {
    return {
        headless: latest.headless,
        takeover: latest.takeover
    };
}

module.exports = { start: start, stop: stop, current: current };
