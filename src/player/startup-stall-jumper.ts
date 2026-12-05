/*
 * Copyright (C) 2023 zheng qian. All Rights Reserved.
 *
 * @author zheng qian <xqq@xqq.im>
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import Log from '../utils/logger';

const STARTUP_STALL_JUMP_SCHEDULE_DELAY_MS: number = 0;

type TimerHandle = any;

class StartupStallJumper {

    private readonly TAG: string = 'StartupStallJumper';

    private _media_element: HTMLMediaElement;
    private _on_direct_seek: (target: number) => void;

    private _canplay_received: boolean = false;
    private _disposed: boolean = false;

    // Bumped whenever the media source is replaced or the jumper is destroyed.
    // A scheduled jump captures the current generation and must not run for an
    // older source after the switch.
    private _source_generation: number = 0;

    // A stall episode starts when playback is stuck and ends after playback
    // resumes, a user seek takes over, or the source is switched.
    private _stall_episode: number = 0;
    private _planned_episode: number | null = null;
    private _jumped_episode: number | null = null;

    private _jump_timer: TimerHandle = null;

    private e: any = null;

    public constructor(media_element: HTMLMediaElement, on_direct_seek: (target: number) => void) {
        this._media_element = media_element;
        this._on_direct_seek = on_direct_seek;

        this.e = {
            onMediaCanPlay: this._onMediaCanPlay.bind(this),
            onMediaStalled: this._onMediaStalled.bind(this),
            onMediaProgress: this._onMediaProgress.bind(this),
            onMediaLoadStart: this._onMediaSourceChanged.bind(this),
            onMediaEmptied: this._onMediaSourceChanged.bind(this),
            onMediaPlaying: this._onMediaPlaying.bind(this),
        };

        this._media_element.addEventListener('canplay', this.e.onMediaCanPlay);
        this._media_element.addEventListener('stalled', this.e.onMediaStalled);
        this._media_element.addEventListener('progress', this.e.onMediaProgress);
        this._media_element.addEventListener('loadstart', this.e.onMediaLoadStart);
        this._media_element.addEventListener('emptied', this.e.onMediaEmptied);
        this._media_element.addEventListener('playing', this.e.onMediaPlaying);
    }

    public destroy(): void {
        if (this._disposed) {
            return;
        }

        this._cancelScheduledJump();

        this._media_element.removeEventListener('canplay', this.e.onMediaCanPlay);
        this._media_element.removeEventListener('stalled', this.e.onMediaStalled);
        this._media_element.removeEventListener('progress', this.e.onMediaProgress);
        this._media_element.removeEventListener('loadstart', this.e.onMediaLoadStart);
        this._media_element.removeEventListener('emptied', this.e.onMediaEmptied);
        this._media_element.removeEventListener('playing', this.e.onMediaPlaying);

        this._source_generation++;
        this._planned_episode = null;
        this._jumped_episode = null;
        this._disposed = true;
        this._media_element = null!;
        this._on_direct_seek = null!;
    }

    // Called by PlayerEngine.seek() for API/user-initiated seeks and by
    // SeekingHandler when the user drags the native media control.
    public notifyUserSeek(_target_seconds?: number): void {
        if (this._disposed) {
            return;
        }

        this._cancelScheduledJump();
        this._planned_episode = null;
        // The user's position wins for the current stall episode. A later
        // playback recovery starts a fresh episode and may jump again.
        this._jumped_episode = this._stall_episode;
    }

    // Reset the state while keeping the same event listeners attached. This is
    // used when a new MediaSource is attached to the same media element.
    public resetForSourceSwitch(): void {
        if (this._disposed) {
            return;
        }

        this._cancelScheduledJump();
        this._source_generation++;
        this._stall_episode++;
        this._canplay_received = false;
        this._planned_episode = null;
        this._jumped_episode = null;
    }

    private _onMediaCanPlay(e: Event): void {
        this._canplay_received = true;
        // Remove canplay listener since it will be fired multiple times
        this._media_element.removeEventListener('canplay', this.e.onMediaCanPlay);
    }

    private _onMediaStalled(e: Event): void {
        this._detectAndFixStuckPlayback(true);
    }

    private _onMediaProgress(e: Event): void {
        this._detectAndFixStuckPlayback(false);
    }

    private _onMediaSourceChanged(e: Event): void {
        this.resetForSourceSwitch();
    }

    private _onMediaPlaying(e: Event): void {
        // Playback has recovered. Close the previous stall episode so a
        // genuinely new stall can schedule its own single jump.
        this._cancelScheduledJump();
        this._stall_episode++;
        this._planned_episode = null;
        this._jumped_episode = null;
    }

    private _detectAndFixStuckPlayback(is_stalled?: boolean): void {
        const media = this._media_element;
        if (!media || this._disposed) {
            return;
        }

        const episode = this._stall_episode;
        if (this._planned_episode === episode || this._jumped_episode === episode) {
            return;
        }

        if (!this._shouldJump(media, is_stalled)) {
            if (!is_stalled && this._canplay_received && media.readyState >= 2) {
                // Playback doesn't stuck, remove progress event listener
                media.removeEventListener('progress', this.e.onMediaProgress);
            }
            return;
        }

        this._planned_episode = episode;
        const source_generation = this._source_generation;

        this._cancelScheduledJump();
        this._jump_timer = this._scheduleDeferred(() => {
            this._jump_timer = null;

            if (this._disposed ||
                source_generation !== this._source_generation ||
                this._planned_episode !== episode) {
                return;
            }

            // Re-read the media state when the deferred plan runs. The buffered
            // edge may already have moved or the stall may have recovered.
            if (!this._shouldJump(this._media_element, true)) {
                this._planned_episode = null;
                return;
            }

            this._commitJump();
        }, STARTUP_STALL_JUMP_SCHEDULE_DELAY_MS);
    }

    private _shouldJump(media: HTMLMediaElement, is_stalled?: boolean): boolean {
        const buffered = media.buffered;

        if (is_stalled || !this._canplay_received || media.readyState < 2) {  // HAVE_CURRENT_DATA
            return buffered.length > 0 && media.currentTime < buffered.start(0);
        }

        return false;
    }

    private _commitJump(): void {
        const media = this._media_element;
        if (!media || this._disposed) {
            return;
        }

        const target = media.buffered.start(0);
        this._planned_episode = null;
        this._jumped_episode = this._stall_episode;

        Log.w(this.TAG, `Playback seems stuck at ${media.currentTime}, seek to ${target}`);
        this._on_direct_seek(target);
        media.removeEventListener('progress', this.e.onMediaProgress);
    }

    private _cancelScheduledJump(): void {
        if (this._jump_timer !== null) {
            this._clearDeferred(this._jump_timer);
            this._jump_timer = null;
        }
    }

    private _scheduleDeferred(callback: () => void, delay_ms: number): TimerHandle {
        const timer_scope: any = typeof window !== 'undefined' ? window :
            (typeof self !== 'undefined' ? self : globalThis);

        if (timer_scope && typeof timer_scope.setTimeout === 'function') {
            return timer_scope.setTimeout(callback, delay_ms);
        }

        // The offline VM test loader does not provide timers. Keep the state
        // machine usable there by committing the plan on the current tick.
        callback();
        return null;
    }

    private _clearDeferred(handle: TimerHandle): void {
        const timer_scope: any = typeof window !== 'undefined' ? window :
            (typeof self !== 'undefined' ? self : globalThis);

        if (timer_scope && typeof timer_scope.clearTimeout === 'function') {
            timer_scope.clearTimeout(handle);
        }
    }

}

export default StartupStallJumper;
