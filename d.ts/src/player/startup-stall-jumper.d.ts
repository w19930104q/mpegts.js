declare class StartupStallJumper {
    private readonly TAG;
    private _media_element;
    private _on_direct_seek;
    private _canplay_received;
    private _disposed;
    private _source_generation;
    private _stall_episode;
    private _planned_episode;
    private _jumped_episode;
    private _jump_timer;
    private e;
    constructor(media_element: HTMLMediaElement, on_direct_seek: (target: number) => void);
    destroy(): void;
    notifyUserSeek(_target_seconds?: number): void;
    resetForSourceSwitch(): void;
    private _onMediaCanPlay;
    private _onMediaStalled;
    private _onMediaProgress;
    private _onMediaSourceChanged;
    private _onMediaPlaying;
    private _detectAndFixStuckPlayback;
    private _shouldJump;
    private _commitJump;
    private _cancelScheduledJump;
    private _scheduleDeferred;
    private _clearDeferred;
}
export default StartupStallJumper;
