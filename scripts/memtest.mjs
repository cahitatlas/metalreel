#!/usr/bin/env node
// Memory soak test: runs a long native render and samples, every ~2 s, the memory of the metalreel process and of the
// VideoToolbox decoder service it talks to (VTDecoderXPCService, out of process), plus system swap.
// "Memory" is phys_footprint (what Activity Monitor shows), read with `footprint -p`; RSS is recorded too.
//
//   node scripts/memtest.mjs [CompositionId=MemorySoak] [--project examples] [--label after] [--frames a-b]
//        [--props '{"pip":false}'] [--interval 2] [--max-mb 9000] [--keep]
//        [--max-memory 8G --max-decoder-memory 6G --max-swap-growth 8G | --no-memory-guard]   (passed to the renderer)
//        --max-mb kills the render if either process exceeds it; --keep keeps the rendered video (deleted by default)
//
//   node scripts/memtest.mjs --chart [before] [after]   → docs/img/memory.svg from the two runs' JSON
//
// Writes bench/results/memory/<label>.csv and <label>.json (paths under the repo or $HOME are stored relative / as ~). MemorySoak needs examples/public/media/talking-head-long.mp4,
// which is made here from talking-head.mp4 (scripts/download-media.sh) with the ffmpeg bundled with Remotion.
import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const argv = process.argv.slice(2);
const opt = {};
const positional = [];
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) opt[argv[i].slice(2)] = true; else { opt[argv[i].slice(2)] = v; i++; } } else positional.push(argv[i]);
const comp = positional[0] ?? 'MemorySoak';
const project = path.resolve(opt.project ?? path.join(ROOT, 'examples'));
const label = opt.label ?? 'run';
const interval = Number(opt.interval ?? 2) * 1000;
const maxMB = Number(opt['max-mb'] ?? 9000);
const outDir = path.join(ROOT, 'bench/results/memory');
/** results are committed to a public repo: no absolute paths (user name, folder layout) */
const scrub = (s) => s.split(ROOT + '/').join('').split(ROOT).join('.').split(os.homedir()).join('~');
fs.mkdirSync(outDir, {recursive: true});
if (opt.chart) { const l = [...(opt.chart === true ? [] : [opt.chart]), ...positional]; chart(l[0] ?? 'before', l[1] ?? 'after'); process.exit(0); }

// long continuous source: the talking-head clip concatenated without re-encoding
const media = path.join(project, 'public/media');
const long = path.join(media, 'talking-head-long.mp4');
if (comp === 'MemorySoak' && !fs.existsSync(long)) {
	const dir = path.join(project, 'node_modules/@remotion/compositor-darwin-arm64');
	if (!fs.existsSync(path.join(media, 'talking-head.mp4'))) { console.error('run scripts/download-media.sh first'); process.exit(1); }
	const list = path.join(media, '.concat.txt');
	fs.writeFileSync(list, Array(115).fill(`file '${path.join(media, 'talking-head.mp4')}'\n`).join(''));
	console.error('making talking-head-long.mp4 (115 × talking-head.mp4, stream copy)…');
	execFileSync(path.join(dir, 'ffmpeg'), ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-an', long], {env: {...process.env, DYLD_LIBRARY_PATH: dir}, stdio: 'inherit'});
	fs.rmSync(list);
}

const sh = (cmd, args) => { try { return execFileSync(cmd, args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}); } catch (e) { return e.stdout ?? ''; } };
const procs = () => sh('ps', ['-axo', 'pid=,ppid=,rss=,comm=']).trim().split('\n').map((l) => { const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/); return m && {pid: +m[1], ppid: +m[2], rss: +m[3] / 1024, comm: m[4]}; }).filter(Boolean);
/** phys_footprint in MB (Activity Monitor's "Memory") */
function footprint(pid) {
	const m = sh('footprint', ['-p', String(pid)]).match(/Footprint:\s*([\d.]+)\s*(B|KB|MB|GB)/);
	return m ? +m[1] * {B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024}[m[2]] : null;
}
const swapMB = () => { const m = sh('sysctl', ['vm.swapusage']).match(/used = ([\d.]+)M/); return m ? +m[1] : null; };
const isDecoder = (p) => p.comm.endsWith('/VTDecoderXPCService');

const decodersBefore = new Set(procs().filter(isDecoder).map((p) => p.pid));
const outFile = path.join(project, 'out', `${comp}-memtest.mp4`);
const cli = [path.join(ROOT, 'js/cli/metalreel.mjs'), 'render', comp, '--project', project, '--muted', '--out', outFile];
for (const k of ['frames', 'props', 'codec', 'bitrate', 'max-memory', 'max-decoder-memory', 'max-swap-growth', 'no-memory-guard']) if (opt[k]) cli.push(...(opt[k] === true ? ['--' + k] : ['--' + k, opt[k]]));
const t0 = Date.now();
const child = spawn(process.execPath, cli, {stdio: ['ignore', 'pipe', 'pipe']});
let frame = 0, done = '', frameLog = [[0, 0]], killed = '';
const onLine = (l) => {
	process.stderr.write(l + '\n');
	if (/frames \d+–\d+ \(/.test(l)) frameLog = [[(Date.now() - t0) / 1000, 0]]; // render loop starts after JS boot
	const m = l.match(/encode: (\d+) frames/); if (m) { frame = +m[1]; frameLog.push([(Date.now() - t0) / 1000, frame]); }
	if (l.startsWith('DONE')) done = l;
};
for (const s of [child.stdout, child.stderr]) { let buf = ''; s.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); } }); }

const csv = path.join(outDir, `${label}.csv`);
fs.writeFileSync(csv, 't_s,frame_logged,metalreel_footprint_mb,metalreel_rss_mb,decoder_footprint_mb,decoder_rss_mb,decoders,metalreel_threads,swap_used_mb\n');
const samples = [];
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
let renderPid = null;
const timer = setInterval(() => {
	const ps = procs();
	renderPid ??= ps.find((p) => p.comm.endsWith('/metalreel') && ps.some((q) => q.pid === p.ppid && q.ppid === process.pid))?.pid ?? null;
	const me = ps.find((p) => p.pid === renderPid);
	const decs = ps.filter((p) => isDecoder(p) && !decodersBefore.has(p.pid));
	const s = {t: r1((Date.now() - t0) / 1000), frameLogged: frame, metalreel: me ? r1(footprint(me.pid)) : null, metalreelRss: me ? r1(me.rss) : null,
		decoder: decs.length ? r1(decs.reduce((a, p) => a + (footprint(p.pid) ?? 0), 0)) : null, decoderRss: decs.length ? r1(decs.reduce((a, p) => a + p.rss, 0)) : null, decoders: decs.length, threads: me ? sh('ps', ['-M', '-p', String(me.pid)]).trim().split('\n').length - 1 : null, swap: r1(swapMB())};
	samples.push(s);
	fs.appendFileSync(csv, [s.t, s.frameLogged, s.metalreel, s.metalreelRss, s.decoder, s.decoderRss, s.decoders, s.threads, s.swap].map((v) => v ?? '').join(',') + '\n');
	if (!killed && Math.max(s.metalreel ?? 0, s.decoder ?? 0) > maxMB) {
		killed = `stopped at ${s.t} s, frame ~${frame}: metalreel ${s.metalreel} MB, decoder ${s.decoder} MB > ${maxMB} MB`;
		console.error('memtest: ' + killed);
		if (renderPid) try { process.kill(renderPid, 'SIGKILL'); } catch {}
		child.kill('SIGKILL');
	}
}, interval);

child.on('close', (code) => {
	clearInterval(timer);
	if (!opt.keep) for (const f of [outFile, ...['.video.mp4', '.audio.m4a', '.mp4'].map((x) => path.join(path.dirname(outFile), `.${path.basename(outFile)}.partial${x}`))]) fs.rmSync(f, {force: true}); // 1.4 GB for the full soak
	// frame at each sample: interpolated between the encoder's progress lines (every 600 frames)
	const fps = done.match(/\(([\d.]+) fps/)?.[1], total = +(done.match(/DONE native (\d+) frames in ([\d.]+) s/)?.[1] ?? 0);
	if (total) frameLog.push([(Date.now() - t0) / 1000, total]);
	for (const s of samples) {
		let i = frameLog.findIndex(([t]) => t >= s.t);
		if (i === 0 || frameLog.length < 2) { s.frame = i === 0 ? 0 : frameLog.at(-1)[1]; continue; }
		if (i < 0) i = frameLog.length - 1; // after the last progress line (render killed): extrapolate at the last rate
		const [ta, fa] = frameLog[i - 1], [tb, fb] = frameLog[i];
		s.frame = Math.round(fa + ((s.t - ta) / Math.max(tb - ta, 1e-9)) * (fb - fa));
	}
	const peak = (k) => Math.max(...samples.map((s) => s[k] ?? 0));
	const result = {label, comp, frames: opt.frames ?? 'all', props: opt.props ?? null, ok: Boolean(done) && !killed, exitCode: code, killed: killed || null, done: done || null, renderFps: fps ? +fps : null, framesRendered: total || frame,
		seconds: (Date.now() - t0) / 1000, peakMetalreelMB: peak('metalreel'), peakDecoderMB: peak('decoder'), peakThreads: peak('threads'), swapStartMB: samples[0]?.swap, swapPeakMB: peak('swap'),
		machine: sh('sysctl', ['-n', 'machdep.cpu.brand_string']).trim() + ', ' + Math.round(+sh('sysctl', ['-n', 'hw.memsize']) / 2 ** 30) + ' GB, macOS ' + sh('sw_vers', ['-productVersion']).trim(),
		samples};
	fs.writeFileSync(path.join(outDir, `${label}.json`), scrub(JSON.stringify(result, null, 1)) + '\n');
	console.error(`memtest ${label}: ${result.ok ? 'completed' : 'FAILED'}, ${result.framesRendered} frames, ${result.renderFps ?? '?'} fps, peak metalreel ${result.peakMetalreelMB} MB, peak decoder ${result.peakDecoderMB} MB, swap ${result.swapStartMB} → peak ${result.swapPeakMB} MB${killed ? ' — ' + killed : ''}`);
	console.error(`wrote ${path.relative(process.cwd(), csv)} and ${label}.json`);
	process.exit(code ?? 1);
});

/** Two panels, MB over rendered frames: the first 2,000 frames (where the old build ran away) and the whole render. */
function chart(a, b) {
	const [A, B] = [a, b].map((l) => JSON.parse(fs.readFileSync(path.join(outDir, `${l}.json`), 'utf8')));
	const series = [[A, 'decoder', 'before · VTDecoderXPCService', '#dc2626'], [A, 'metalreel', 'before · metalreel', '#f59e0b'],
		[B, 'decoder', 'after · VTDecoderXPCService', '#2563eb'], [B, 'metalreel', 'after · metalreel', '#7c3aed']];
	const W = 1000, H = 440, top = 110, bottom = 56, panelW = 400, gap = 90, left = 70;
	const yMax = Math.ceil(Math.max(...[A, B].flatMap((r) => r.samples.flatMap((s) => [s.decoder ?? 0, s.metalreel ?? 0]))) / 2000) * 2000;
	const fmt = (v) => (v >= 1000 ? `${v / 1000}k` : `${v}`);
	const panel = (x0, xMax, title) => {
		const X = (f) => x0 + (f / xMax) * panelW, Y = (v) => H - bottom - (v / yMax) * (H - top - bottom);
		let g = `<text x="${x0}" y="${top - 12}" font-size="13" font-weight="600" fill="#0f172a">${title}</text>`;
		for (let v = 0; v <= yMax; v += 2000) g += `<line x1="${x0}" x2="${x0 + panelW}" y1="${Y(v)}" y2="${Y(v)}" stroke="#e2e8f0"/><text x="${x0 - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="11" fill="#64748b">${v / 1000} GB</text>`;
		const step = xMax <= 2000 ? 500 : 10000;
		for (let f = 0; f <= xMax; f += step) g += `<text x="${X(f)}" y="${H - bottom + 18}" text-anchor="middle" font-size="11" fill="#64748b">${fmt(f)}</text>`;
		g += `<text x="${x0 + panelW / 2}" y="${H - bottom + 38}" text-anchor="middle" font-size="12" fill="#334155">frames rendered</text>`;
		for (const [r, k, , color] of series) {
			const pts = r.samples.filter((s) => s.metalreel != null && s[k] != null && s.frame != null && s.frame <= xMax).map((s) => `${X(s.frame).toFixed(1)},${Y(s[k]).toFixed(1)}`);
			if (pts.length) g += `<polyline points="${pts.join(' ')}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linejoin="round"/>`;
		}
		return g;
	};
	const killedAt = A.samples.filter((s) => s.metalreel != null).at(-1);
	const sub = `1920×1080 · ${B.framesRendered.toLocaleString('en-US')}-frame native render · phys_footprint sampled every second · ${B.machine}`;
	const legend = series.map(([, , label, color], i) => `<rect x="${24 + i * 230}" y="68" width="14" height="4" rx="2" fill="${color}"/><text x="${44 + i * 230}" y="74" font-size="12" fill="#334155">${label}</text>`).join('');
	const note = A.killed ? `<text x="${left + 8}" y="${top + 14}" font-size="11" fill="#dc2626">before: stopped at ~${killedAt.frame.toLocaleString('en-US')} frames, decoder ${(killedAt.decoder / 1000).toFixed(1)} GB</text>` : '';
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif">
<rect width="${W}" height="${H}" rx="16" fill="#ffffff"/><rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="16" fill="none" stroke="#e2e8f0"/>
<text x="24" y="34" font-size="20" font-weight="700" fill="#0f172a">Memory during a long render (lower and flat is better)</text><text x="24" y="52" font-size="12" fill="#64748b">${sub}</text>
${legend}${panel(left, 2000, 'First 2,000 frames')}${note}${panel(left + panelW + gap, Math.ceil(B.framesRendered / 10000) * 10000, 'Whole render')}</svg>\n`;
	fs.writeFileSync(path.join(ROOT, 'docs/img/memory.svg'), svg);
	console.log('wrote docs/img/memory.svg');
}
