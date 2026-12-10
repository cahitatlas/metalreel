// Memory soak test (scripts/memtest.mjs): a 32-minute talking-head render that plays one long source
// continuously with <OffthreadVideo>, plus a looping picture-in-picture (a seek every 5 s) and a text overlay.
// The long source is media/talking-head-long.mp4: talking-head.mp4 concatenated with ffmpeg -c copy (see memtest.mjs).
import {AbsoluteFill, Loop, OffthreadVideo, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import {inter} from '../fonts';

export const memorySoakDefaults = {pip: true, pipLoop: 120}; // pipLoop: frames per PiP loop (each loop is a seek back)

export const MemorySoak: React.FC<{pip: boolean; pipLoop: number}> = ({pip, pipLoop}) => {
	const frame = useCurrentFrame();
	const {fps, durationInFrames} = useVideoConfig();
	const s = Math.floor(frame / fps);
	return (
		<AbsoluteFill style={{backgroundColor: 'black', fontFamily: inter}}>
			<OffthreadVideo muted src={staticFile('media/talking-head-long.mp4')} style={{width: '100%', height: '100%', objectFit: 'cover'}} />
			{pip ? (
				<div style={{position: 'absolute', right: 60, top: 60, width: 300, height: 400, borderRadius: 24, overflow: 'hidden', border: '5px solid white'}}>
					<Loop durationInFrames={pipLoop}>
						<OffthreadVideo muted src={staticFile('media/talking-head.mp4')} startFrom={48} style={{width: '100%', height: '100%', objectFit: 'cover'}} />
					</Loop>
				</div>
			) : null}
			<div style={{position: 'absolute', left: 60, bottom: 60, padding: '16px 28px', borderRadius: 16, backgroundColor: 'rgba(15, 18, 30, 0.72)', color: 'white', fontSize: 40, fontWeight: 600}}>
				{`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} · frame ${frame}`}
			</div>
			<div style={{position: 'absolute', left: 0, bottom: 0, height: 8, width: `${(frame / durationInFrames) * 100}%`, backgroundColor: '#38bdf8'}} />
		</AbsoluteFill>
	);
};
