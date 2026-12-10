// Stability for long renders: a render must never take the Mac down with it, and a failed render must never leave a partial
// file or destroy a previous good output.
//
//  • Memory guard (Monitor): about once a second it reads the phys_footprint ("Memory" in Activity Monitor) of this process,
//    of the VTDecoderXPCService instances this render uses (VideoToolbox decodes out of process) and system swap. Over a limit
//    for two samples in a row, the render stops cleanly with exit code 3.
//  • Cleanup (Session): temp files are registered here. fail(), a guard stop and SIGINT/SIGTERM/SIGHUP remove them.
//  • Priority: QoS for the render threads (--background: utility QoS, nice 10, low-priority GPU work), no idle system
//    sleep while rendering, and a pause instead of an abort while the Mac is critically hot.
import Foundation
import Darwin
import Synchronization

func log(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }
func fail(_ s: String) -> Never { Session.stop(code: 1, "error: " + s) }

enum Session {
	nonisolated(unsafe) static var background = false
	/// QoS of the frame loop, the Core Image workers, the video prefetch threads and the audio mix. The process main thread
	/// starts at user-interactive, the class the UI runs at; a render is work the user waits for, not UI, so it runs one class
	/// lower at no measurable cost. --background: utility (plus nice 10 and low-priority GPU work), about 5 % slower on an
	/// idle Mac. Background QoS was not chosen: on Apple silicon it confines the threads to the efficiency cores (3.3× slower).
	nonisolated(unsafe) static var qos: DispatchQoS.QoSClass = .userInitiated
	static let frame = Atomic<Int>(0)
	private static let lock = NSLock()
	nonisolated(unsafe) private static var temps: [URL] = []
	nonisolated(unsafe) private static var stopRequest: (code: Int32, message: String)?
	nonisolated(unsafe) private static var stopRequested = Date.distantPast
	nonisolated(unsafe) private static var signals: [DispatchSourceSignal] = []
	nonisolated(unsafe) private static var activity: NSObjectProtocol?
	nonisolated(unsafe) static weak var encoder: FrameEncoder?
	private static let exiting = Atomic<Bool>(false)
	private static let hot = Atomic<Bool>(false)

	/// Call once before rendering: priority, sleep prevention, signal handlers, memory guard.
	static func begin(background bg: Bool, limits: Monitor.Limits) {
		background = bg
		qos = bg ? .utility : .userInitiated
		if bg { setpriority(PRIO_PROCESS, 0, 10) }
		pthread_set_qos_class_self_np(qos.rawValue, 0)
		activity = ProcessInfo.processInfo.beginActivity(options: bg ? [.background, .idleSystemSleepDisabled] : [.userInitiated, .idleSystemSleepDisabled], reason: "MetalReel render")
		for sig in [SIGINT, SIGTERM, SIGHUP] {
			signal(sig, SIG_IGN)
			let s = DispatchSource.makeSignalSource(signal: sig, queue: .global(qos: .userInitiated))
			let name = sig == SIGINT ? "SIGINT" : sig == SIGTERM ? "SIGTERM" : "SIGHUP"
			s.setEventHandler { requestStop(code: 130, "interrupted (\(name)): stopping, removing partial output") }
			s.resume(); signals.append(s)
		}
		Monitor.shared.start(limits)
	}

	static func addTemp(_ u: URL) { lock.lock(); temps.append(u); lock.unlock() }
	static func forgetTemp(_ u: URL) { lock.lock(); temps.removeAll { $0 == u }; lock.unlock() }
	/// Remove every registered temp file (safe from any thread, more than once).
	static func cleanUp() {
		if Thread.isMainThread { encoder?.cancel() }
		lock.lock(); let t = temps; temps.removeAll(); lock.unlock()
		for u in t { try? FileManager.default.removeItem(at: u) }
	}
	/// Log, remove temp files and exit. Uses _exit: other threads (Core Image, VideoToolbox, an export) may still be running and
	/// must not see static destructors run under them.
	static func stop(code: Int32, _ message: String) -> Never {
		if exiting.exchange(true, ordering: .acquiringAndReleasing) { while true { sleep(60) } } // another thread is already exiting
		log(message)
		cleanUp()
		fflush(stdout); fflush(stderr)
		_exit(code)
	}
	/// Ask the frame loop to stop at the next frame boundary. If it does not get there within 5 s (blocked waiting for Chrome,
	/// inside an export, or hung), stop from here. A second Ctrl-C stops at once.
	static func requestStop(code: Int32, _ message: String) {
		lock.lock(); let first = stopRequest == nil; if first { stopRequest = (code, message); stopRequested = Date() }; let since = Date().timeIntervalSince(stopRequested); lock.unlock()
		// a terminal Ctrl-C arrives twice (from the tty and forwarded by the CLI): only a later one means "now"
		if !first { if code == 130 && since > 1 { stop(code: 130, "interrupted again: stopping now") }; return }
		DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 5) { stop(code: code, message) }
	}
	/// Frame loop, between frames (main thread): honour a stop request, wait while the Mac is critically hot.
	static func checkpoint(frame f: Int? = nil) {
		if let f { frame.store(f, ordering: .relaxed) }
		lock.lock(); let r = stopRequest; lock.unlock()
		if let r { stop(code: r.code, r.message) }
		if hot.load(ordering: .relaxed) { coolDown() }
	}
	static func setHot(_ v: Bool) { hot.store(v, ordering: .relaxed) }
	/// Thermal state critical: pause (in 5 s steps) until it drops to serious or lower; give up after 10 minutes.
	private static func coolDown() {
		guard ProcessInfo.processInfo.thermalState == .critical else { return }
		let t0 = Date(), f = frame.load(ordering: .relaxed)
		log("  [thermal] the Mac is critically hot at frame \(f): pausing until it cools down (checking every 5 s, giving up after 10 min)")
		while ProcessInfo.processInfo.thermalState == .critical {
			let waited = Date().timeIntervalSince(t0)
			if waited > 600 { stop(code: 3, "error: the Mac stayed critically hot for 10 minutes at frame \(f); stopped and removed the partial output. Let it cool down (or render with --background) and try again.") }
			for _ in 0..<20 { usleep(250_000); lock.lock(); let r = stopRequest; lock.unlock(); if let r { stop(code: r.code, r.message) } }
			if Int(waited + 5) % 60 == 0 { log(String(format: "  [thermal] still critical after %.0f s", waited + 5)) }
		}
		log(String(format: "  [thermal] cooled down after %.0f s, resuming", Date().timeIntervalSince(t0)))
	}
}

/// Run async AVFoundation work to completion from synchronous code. The renderer stays on the real main thread (8 MB stack,
/// and WebKit requires it); Swift task threads only have 512 KB of stack. Stop requests are honoured while waiting.
func blocking<T>(_ f: @escaping () async throws -> T) throws -> T {
	var result: Result<T, Error>?
	let sem = DispatchSemaphore(value: 0)
	Task.detached(priority: Session.background ? .utility : .userInitiated) { do { result = .success(try await f()) } catch { result = .failure(error) }; sem.signal() }
	while sem.wait(timeout: .now() + 0.25) == .timedOut { Session.checkpoint() }
	return try result!.get()
}

/// "8G", "300M", "512k", "1.5GB" or plain bytes → bytes.
func parseBytes(_ s: String) -> UInt64? {
	var t = s.trimmingCharacters(in: .whitespaces).uppercased(); if t.hasSuffix("B") { t.removeLast() }
	let m: Double = t.hasSuffix("G") ? 1_073_741_824 : t.hasSuffix("M") ? 1_048_576 : t.hasSuffix("K") ? 1024 : 1
	if m > 1 { t.removeLast() }
	return Double(t).map { UInt64($0 * m) }
}
func fmtBytes(_ b: UInt64) -> String { b >= 1 << 30 ? String(format: "%.1f GB", Double(b) / Double(1 << 30)) : String(format: "%.0f MB", Double(b) / Double(1 << 20)) }

/// Memory guard, sampled on a utility-QoS timer (about 0.1 ms of CPU per second).
final class Monitor {
	static let shared = Monitor()
	struct Limits {
		var renderer: UInt64 = 8 << 30, decoder: UInt64 = 6 << 30, swapGrowth: UInt64 = 8 << 30, enabled = true
		/// --max-memory / METALREEL_MAX_MEMORY, --max-decoder-memory / METALREEL_MAX_DECODER_MEMORY,
		/// --max-swap-growth / METALREEL_MAX_SWAP_GROWTH, --no-memory-guard / METALREEL_NO_MEMORY_GUARD=1
		static func from(args: [String: String], flags: Set<String>) -> Limits {
			let env = ProcessInfo.processInfo.environment
			var l = Limits()
			func get(_ k: String, _ e: String) -> UInt64? {
				guard let s = args[k] ?? env[e] else { return nil }
				guard let v = parseBytes(s), v > 0 else { fail("--\(k): expected a size like 8G or 500M, got '\(s)'") }
				return v
			}
			if let v = get("max-memory", "METALREEL_MAX_MEMORY") { l.renderer = v }
			if let v = get("max-decoder-memory", "METALREEL_MAX_DECODER_MEMORY") { l.decoder = v }
			if let v = get("max-swap-growth", "METALREEL_MAX_SWAP_GROWTH") { l.swapGrowth = v }
			if flags.contains("no-memory-guard") || ["1", "true", "yes"].contains(env["METALREEL_NO_MEMORY_GUARD"]?.lowercased() ?? "") { l.enabled = false }
			return l
		}
	}
	private var limits = Limits()
	private var timer: DispatchSourceTimer?
	private let queue = DispatchQueue(label: "memory-guard", qos: .utility)
	private var known = Set<pid_t>(), decoders = Set<pid_t>()
	private var swap0: UInt64 = 0, strikes = 0, decoderUnreadable = false
	private let myPid = getpid(), myResponsible: pid_t?
	private let responsible: (@convention(c) (pid_t) -> pid_t)?
	private(set) var peakSelf: UInt64 = 0, peakDecoder: UInt64 = 0, peakSwapGrowth: UInt64 = 0

	private init() {
		// Private but long-standing libsystem call: the process an XPC service instance works for. Used only to skip decoder
		// services started by other apps during the render; without it, every decoder started after the render began counts.
		responsible = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid").map { unsafeBitCast($0, to: (@convention(c) (pid_t) -> pid_t).self) }
		myResponsible = responsible?(getpid())
	}

	func start(_ l: Limits) {
		limits = l
		queue.sync {
			swap0 = Monitor.swapUsed()
			known = Set(Monitor.allPids()) // decoder services that already exist belong to someone else
		}
		let t = DispatchSource.makeTimerSource(queue: queue)
		t.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(200))
		t.setEventHandler { [weak self] in self?.sample() }
		t.resume(); timer = t
	}

	private func sample(check: Bool = true) {
		Session.setHot(ProcessInfo.processInfo.thermalState == .critical)
		let me = Monitor.selfFootprint()
		for pid in Monitor.allPids() where !known.contains(pid) {
			known.insert(pid)
			var buf = [CChar](repeating: 0, count: Int(MAXPATHLEN))
			guard proc_pidpath(pid, &buf, UInt32(buf.count)) > 0, String(cString: buf).hasSuffix("/VTDecoderXPCService") else { continue }
			if let responsible, let mine = myResponsible { let r = responsible(pid); if r != mine && r != myPid { continue } }
			decoders.insert(pid)
		}
		var dec: UInt64 = 0
		for pid in decoders {
			if let f = Monitor.footprint(pid) { dec += f; continue }
			if kill(pid, 0) != 0 { decoders.remove(pid); continue } // exited
			if !decoderUnreadable { decoderUnreadable = true; log("  [warn] memory guard: cannot read the memory of VTDecoderXPCService (pid \(pid), errno \(errno)); the decoder limit is not checked") }
		}
		let sw = Monitor.swapUsed(), swapGrowth = sw > swap0 ? sw - swap0 : 0
		peakSelf = max(peakSelf, me); peakDecoder = max(peakDecoder, dec); peakSwapGrowth = max(peakSwapGrowth, swapGrowth)
		guard check, limits.enabled else { return }
		var over: String?
		if me > limits.renderer { over = "metalreel uses \(fmtBytes(me)) (limit \(fmtBytes(limits.renderer)), --max-memory)" }
		else if dec > limits.decoder { over = "the video decoder (VTDecoderXPCService) uses \(fmtBytes(dec)) (limit \(fmtBytes(limits.decoder)), --max-decoder-memory)" }
		else if swapGrowth > limits.swapGrowth { over = "system swap grew by \(fmtBytes(swapGrowth)) since the render started (limit \(fmtBytes(limits.swapGrowth)), --max-swap-growth)" }
		guard let over else { strikes = 0; return }
		strikes += 1
		guard strikes >= 2 else { return } // one sample over the limit can be a transient spike
		let f = Session.frame.load(ordering: .relaxed)
		Session.requestStop(code: 3, """
			error: memory guard: \(over) at frame \(f).
			  now: metalreel \(fmtBytes(me)), decoder \(fmtBytes(dec)), swap +\(fmtBytes(swapGrowth)) (\(fmtBytes(sw)) used)
			  Stopped before the Mac runs out of memory; the partial output was removed (an existing file at the output path is untouched).
			  Memory that keeps growing with the frame count is a leak: please report it. To render anyway, raise the limit or pass --no-memory-guard.
			""")
	}

	/// "peak memory: metalreel 380 MB, decoder 260 MB, swap +0 MB" for the DONE line.
	func summary() -> String {
		queue.sync { sample(check: false) }
		return "peak memory: metalreel \(fmtBytes(peakSelf)), decoder \(fmtBytes(peakDecoder)), swap +\(fmtBytes(peakSwapGrowth))"
	}

	static func selfFootprint() -> UInt64 {
		var info = task_vm_info_data_t()
		var n = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
		let kr = withUnsafeMutablePointer(to: &info) { $0.withMemoryRebound(to: integer_t.self, capacity: Int(n)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &n) } }
		return kr == KERN_SUCCESS ? info.phys_footprint : 0
	}
	/// phys_footprint of another process (works without root for the user's own processes, including XPC services).
	static func footprint(_ pid: pid_t) -> UInt64? {
		var ri = rusage_info_v4()
		let rc = withUnsafeMutablePointer(to: &ri) { $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_V4, $0) } }
		return rc == 0 ? ri.ri_phys_footprint : nil
	}
	static func allPids() -> [pid_t] {
		let n = proc_listallpids(nil, 0); guard n > 0 else { return [] }
		var pids = [pid_t](repeating: 0, count: Int(n) + 64)
		let m = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
		return Array(pids.prefix(Int(max(0, m)))).filter { $0 > 0 }
	}
	static func swapUsed() -> UInt64 {
		var sw = xsw_usage(), size = MemoryLayout<xsw_usage>.size
		return sysctlbyname("vm.swapusage", &sw, &size, nil, 0) == 0 ? sw.xsu_used : 0
	}
}
