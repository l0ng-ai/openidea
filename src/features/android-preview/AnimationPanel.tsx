import { useMemo, useRef } from "react";
import { tx } from "@/platform/i18n";
import type { TrackedAnimation } from "@/platform/ipc";
import { Button, Icon, IconButton, Select, Slider, T, type SelectOption } from "@/ui";
import styles from "./AndroidPreview.module.css";

const SPEED_OPTIONS: SelectOption[] = [
  { value: "0.25", label: "0.25×", verbatim: true },
  { value: "0.5", label: "0.5×", verbatim: true },
  { value: "1", label: "1×", verbatim: true },
  { value: "2", label: "2×", verbatim: true },
];

export interface AnimationPanelProps {
  animations: TrackedAnimation[];
  hasClock: boolean;
  clockTimeMs: number;
  maxDurationMs: number;
  playing: boolean;
  loop: boolean;
  speed: string;
  busy: boolean;
  onSeek: (timeMs: number) => void;
  onTogglePlay: () => void;
  onToggleLoop: () => void;
  onSpeedChange: (speed: string) => void;
  onUpdateStates: (animationId: string, fromState: string | null, toState: string | null) => void;
}

export function AnimationPanel({
  animations,
  hasClock,
  clockTimeMs,
  maxDurationMs,
  playing,
  loop,
  speed,
  busy,
  onSeek,
  onTogglePlay,
  onToggleLoop,
  onSpeedChange,
  onUpdateStates,
}: AnimationPanelProps) {
  const lastStatePairRef = useRef<Record<string, [string, string]>>({});
  const sliderMax = Math.max(maxDurationMs, 1);
  const clampedTime = Math.min(Math.max(0, Math.round(clockTimeMs)), sliderMax);
  const canScrub = hasClock && maxDurationMs > 0;

  const summaryText = useMemo(() => {
    if (!hasClock) return tx("Animation clock inactive");
    return `${clampedTime} / ${maxDurationMs} ms`;
  }, [hasClock, clampedTime, maxDurationMs]);

  return (
    <section className={styles.animationPanel} aria-label={tx("Animation preview")}>
      <div className={styles.animationHeader}>
        <div className={styles.animationControls}>
          <IconButton
            icon={playing ? "pause" : "resume"}
            size="small"
            disabled={!canScrub}
            title={playing ? "Pause Animation" : "Play Animation"}
            aria-label={playing ? tx("Pause Animation") : tx("Play Animation")}
            onClick={onTogglePlay}
          />
          <IconButton
            icon="rerun-automatically"
            size="small"
            pressed={loop}
            disabled={!canScrub}
            title="Loop Animation"
            aria-label={tx("Loop Animation")}
            onClick={onToggleLoop}
          />
          <Select
            className={styles.speedSelect}
            value={speed}
            options={SPEED_OPTIONS}
            onChange={onSpeedChange}
            disabled={!canScrub}
            aria-label={tx("Playback speed")}
            title={tx("Playback speed")}
          />
        </div>
        <div className={styles.animationSliderWrap}>
          <Slider
            className={styles.animationSlider}
            min={0}
            max={sliderMax}
            step={1}
            value={clampedTime}
            unit=" ms"
            disabled={!canScrub}
            aria-label="Animation timeline"
            onChange={onSeek}
          />
        </div>
        <span className={styles.animationTimeMeta}>{summaryText}</span>
      </div>

      <div className={styles.animationList}>
        {animations.length === 0 ? (
          <div className={styles.animationEmpty}>
            <Icon name="info" size={14} className={styles.infoIcon} />
            <span>
              {busy ? (
                <T>Starting animation preview session…</T>
              ) : (
                <T>
                  No Compose animations subscribed yet. Click elements in the preview or use Compose animation APIs
                  (animate*AsState, updateTransition, AnimatedVisibility).
                </T>
              )}
            </span>
          </div>
        ) : (
          animations.map((anim) => {
            const states = anim.states ?? [];
            const isAnimatedVisibility = anim.type === "ANIMATED_VISIBILITY";
            const hasPair = states.length >= 2;
            const canToggleState = hasPair || isAnimatedVisibility || anim.type === "ANIMATE_X_AS_STATE";
            const firstState = states[0] ?? "";
            const secondState = states[1] ?? "";
            return (
              <div key={anim.id} className={styles.animationRow}>
                <div className={styles.animationRowMain}>
                  <span className={styles.animationLabel}>{anim.label || anim.id}</span>
                  <span className={styles.animationType}>{anim.type}</span>
                </div>
                {canToggleState && (
                  <div className={styles.animationStateActions}>
                    <Button
                      size="small"
                      disabled={busy}
                      onClick={() => {
                        if (isAnimatedVisibility) {
                          const prev = lastStatePairRef.current[anim.id];
                          const nextState = prev?.[0] === "Exit" ? "Enter" : "Exit";
                          lastStatePairRef.current[anim.id] = [nextState, nextState];
                          onUpdateStates(anim.id, nextState, null);
                          return;
                        }
                        if (!hasPair) {
                          onUpdateStates(anim.id, null, null);
                          return;
                        }
                        const prev = lastStatePairRef.current[anim.id];
                        const [from, to] =
                          prev && prev[0] === firstState && prev[1] === secondState
                            ? [secondState, firstState]
                            : [firstState, secondState];
                        lastStatePairRef.current[anim.id] = [from, to];
                        onUpdateStates(anim.id, from, to);
                      }}
                    >
                      <T>Swap States</T>
                    </Button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
