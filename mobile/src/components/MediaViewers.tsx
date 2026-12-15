import { useRef, useState } from 'react';
import { formatDuration } from '../utils/fileLinks';

export function ImageViewer({ src, name }: { src: string; name: string }) {
  const [scale, setScale] = useState(1);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);

  const zoomIn = () => setScale((s) => Math.min(3, Number((s + 0.25).toFixed(2))));
  const zoomOut = () => setScale((s) => Math.max(0.5, Number((s - 0.25).toFixed(2))));
  const reset = () => setScale(1);

  return (
    <div className="media-stage" data-testid="image-viewer">
      <img
        src={src}
        alt={name}
        className="image-canvas"
        style={{ transform: `scale(${scale})` }}
        onLoad={(e) => {
          const el = e.currentTarget;
          if (el.naturalWidth && el.naturalHeight) {
            setDims({ w: el.naturalWidth, h: el.naturalHeight });
          }
        }}
        onDoubleClick={() => setScale((s) => (s === 1 ? 2 : 1))}
      />
      <div className="media-controls-bar">
        <button type="button" className="icon-btn" aria-label="Zoom out" onClick={zoomOut}>
          <i className="ri-zoom-out-line" aria-hidden="true" />
        </button>
        <button type="button" className="action-pill mono" onClick={reset}>
          {Math.round(scale * 100)}%
        </button>
        <button type="button" className="icon-btn" aria-label="Zoom in" onClick={zoomIn}>
          <i className="ri-zoom-in-line" aria-hidden="true" />
        </button>
        {dims && (
          <span className="mono" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-tertiary)', padding: '0 8px' }}>
            {dims.w}x{dims.h}
          </span>
        )}
      </div>
    </div>
  );
}

const WAVE_BARS = [24, 48, 36, 72, 92, 58, 42, 84, 66, 30, 52, 88, 76, 44, 62, 94, 54, 38, 70, 48, 32, 64, 40, 26];
const RATES = [1, 1.25, 1.5, 2];

export function AudioPlayer({ src, name }: { src: string; name: string }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [rateIdx, setRateIdx] = useState(0);

  const togglePlay = async () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      await el.play().catch(() => {});
      setPlaying(true);
    } else {
      el.pause();
      setPlaying(false);
    }
  };

  const seekBy = (delta: number) => {
    const el = audioRef.current;
    if (!el) return;
    const next = Math.max(0, Math.min(duration || el.duration || 0, el.currentTime + delta));
    el.currentTime = next;
    setCurrentTime(next);
  };

  const cycleRate = () => {
    const nextIdx = (rateIdx + 1) % RATES.length;
    setRateIdx(nextIdx);
    if (audioRef.current) {
      audioRef.current.playbackRate = RATES[nextIdx];
    }
  };

  const progress = duration > 0 ? currentTime / duration : 0;

  return (
    <div className="media-stage" data-testid="audio-player">
      <div className="audio-panel">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
            <i className="ri-volume-up-line" style={{ fontSize: '20px', color: 'var(--accent)' }} aria-hidden="true" />
            <span className="mono" style={{ fontSize: 'var(--text-sm)', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {name}
            </span>
          </div>
          <button type="button" className="action-pill mono" onClick={cycleRate}>
            {RATES[rateIdx]}x
          </button>
        </div>

        <div className="audio-bars" aria-hidden="true">
          {WAVE_BARS.map((height, idx) => {
            const active = idx / WAVE_BARS.length <= progress;
            return (
              <div
                key={idx}
                className={`audio-bar ${active ? 'active' : ''}`}
                style={{ height: `${height}%` }}
              />
            );
          })}
        </div>

        <div>
          <input
            type="range"
            className="range-slider"
            aria-label="Audio progress"
            min={0}
            max={duration || 100}
            step={0.1}
            value={currentTime}
            onChange={(e) => {
              const val = Number(e.target.value);
              if (audioRef.current) audioRef.current.currentTime = val;
              setCurrentTime(val);
            }}
          />
          <div className="time-row" style={{ marginTop: '8px' }}>
            <span>{formatDuration(currentTime)}</span>
            <span>{formatDuration(duration)}</span>
          </div>
        </div>

        <div className="transport-row">
          <button type="button" className="icon-btn" aria-label="Rewind 10 seconds" onClick={() => seekBy(-10)}>
            <i className="ri-replay-10-line" aria-hidden="true" />
          </button>
          <button type="button" className="play-primary" aria-label={playing ? 'Pause' : 'Play'} onClick={() => void togglePlay()}>
            <i className={playing ? 'ri-pause-fill' : 'ri-play-fill'} aria-hidden="true" />
          </button>
          <button type="button" className="icon-btn" aria-label="Forward 10 seconds" onClick={() => seekBy(10)}>
            <i className="ri-forward-10-line" aria-hidden="true" />
          </button>
        </div>

        <audio
          ref={audioRef}
          src={src}
          preload="metadata"
          onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
          onEnded={() => setPlaying(false)}
        />
      </div>
    </div>
  );
}

export function VideoPlayer({ src, name }: { src: string; name: string }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  const togglePlay = async () => {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) {
      await el.play().catch(() => {});
      setPlaying(true);
    } else {
      el.pause();
      setPlaying(false);
    }
  };

  const toggleMute = () => {
    const el = videoRef.current;
    if (!el) return;
    el.muted = !el.muted;
    setMuted(el.muted);
  };

  return (
    <div className="media-stage" data-testid="video-player">
      <div className="video-panel">
        <video
          ref={videoRef}
          src={src}
          playsInline
          preload="metadata"
          aria-label={name}
          className="video-el"
          onClick={() => void togglePlay()}
          onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
          onEnded={() => setPlaying(false)}
        />
        <div className="video-controls">
          <input
            type="range"
            className="range-slider"
            aria-label="Video progress"
            min={0}
            max={duration || 100}
            step={0.1}
            value={currentTime}
            onChange={(e) => {
              const val = Number(e.target.value);
              if (videoRef.current) videoRef.current.currentTime = val;
              setCurrentTime(val);
            }}
          />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <button type="button" className="icon-btn" aria-label={playing ? 'Pause video' : 'Play video'} onClick={() => void togglePlay()}>
                <i className={playing ? 'ri-pause-fill' : 'ri-play-fill'} aria-hidden="true" />
              </button>
              <button type="button" className="icon-btn" aria-label={muted ? 'Unmute' : 'Mute'} onClick={toggleMute}>
                <i className={muted ? 'ri-volume-mute-line' : 'ri-volume-up-line'} aria-hidden="true" />
              </button>
            </div>
            <span className="mono" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-tertiary)' }}>
              {formatDuration(currentTime)} / {formatDuration(duration)}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
