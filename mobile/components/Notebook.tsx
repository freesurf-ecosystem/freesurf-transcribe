import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Easing, NativeScrollEvent, NativeSyntheticEvent, PixelRatio, Pressable, ScrollView, StyleSheet, Text, TextLayoutEventData, View, useWindowDimensions } from "react-native";
import { useFonts } from "expo-font";
import { Check, Pencil } from "lucide-react-native";

// The notebook look: handwriting on ruled paper. Every row of text is exactly LINE tall so it sits on a rule.
const LINE = 32;
const MARGIN = 42;
const FONT = "PatrickHand";
// New text arrives in batches (see LIVE_REFRESH_MS). Each batch is written out over this long, so the pen keeps moving.
const WRITE_MS = 4400;
const NOTES_WRITE_MS = 3200;

const LIGHT = {
  paper: "#fffdf5", rule: "#cfdff0", margin: "#f0a3a3", ink: "#22304f", wet: "#6f86bd", faint: "#94a0b5",
  marker: "#ffe873", edge: "#e2dccb", divide: "#9db4d6", tab: "#e8eff9",
};
const DARK = {
  paper: "#17191f", rule: "#28303d", margin: "#6b3a40", ink: "#ece7d8", wet: "#8fa9e6", faint: "#7f899c",
  marker: "#6a5a12", edge: "#2a2d35", divide: "#46536b", tab: "#222836",
};
export type Palette = typeof LIGHT;
const PENCIL_WOOD = "#ffc93c";
const PENS_LIGHT = ["#2558c9", "#c0392b", "#1e8a5a", "#8142b8", "#b8650f"];
const PENS_DARK = ["#7fa6ff", "#ff9488", "#6fd6a6", "#cb9bf2", "#f0b064"];

export type NotebookSegment = { speaker: string; start: number; text: string };

function useHandwriting() {
  const [ready] = useFonts({ [FONT]: require("../assets/fonts/PatrickHand-Regular.ttf") });
  return ready ? FONT : undefined;
}

/** Everything another screen needs to write on the same paper. */
export function useNotebook(isDark?: boolean) {
  const font = useHandwriting();
  const row = useRowHeight();
  return { font, row, colors: isDark ? DARK : LIGHT, pens: isDark ? PENS_DARK : PENS_LIGHT, margin: MARGIN };
}

function useRowHeight() {
  const { fontScale } = useWindowDimensions();
  return PixelRatio.roundToNearestPixel(LINE * fontScale);
}

// Words, or single characters for scripts written without spaces.
const NO_SPACES = "\\u0e00-\\u0eff\\u1000-\\u109f\\u1780-\\u17ff\\u3040-\\u30ff\\u3400-\\u9fff";
const TOKEN = new RegExp(`\\s*[${NO_SPACES}]|\\s*[^\\s${NO_SPACES}]+`, "g");
function tokenize(text: string): string[] {
  return text.match(TOKEN) || [];
}

// Counts up to `total`, spreading whatever is waiting evenly over `spreadMs`.
function usePen(total: number, spreadMs: number, animate: boolean, restartKey: unknown = 0): number {
  const [written, setWritten] = useState(animate ? 0 : total);
  const writtenRef = useRef(written);
  const keyRef = useRef(restartKey);
  if (keyRef.current !== restartKey) {
    keyRef.current = restartKey;
    writtenRef.current = 0;
  }
  useEffect(() => {
    if (!animate) return;
    const from = Math.min(writtenRef.current, total);
    writtenRef.current = from;
    setWritten(from);
    const waiting = total - from;
    if (waiting <= 0) return;
    const duration = Math.min(spreadMs, waiting * 380);
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const next = Math.min(total, from + Math.ceil(((Date.now() - startedAt) / duration) * waiting));
      if (next !== writtenRef.current) {
        writtenRef.current = next;
        setWritten(next);
      }
      if (next >= total) clearInterval(timer);
    }, 50);
    return () => clearInterval(timer);
  }, [total, spreadMs, animate, restartKey]);
  return animate ? Math.min(writtenRef.current, total) : total;
}

// The pencil that does the writing. It hops along after the last word, scribbling, and nods off when there's nothing to write.
function WritingPencil({ x, y, busy, color }: { x: number; y: number; busy: boolean; color: string }) {
  const at = useRef(new Animated.ValueXY({ x, y })).current;
  const wiggle = useRef(new Animated.Value(0)).current;
  const row = useRef(y);
  useEffect(() => {
    // Along the line it slides; to a new line it swings back faster, like a hand would.
    const newRow = row.current !== y;
    row.current = y;
    const move = Animated.timing(at, { toValue: { x, y }, duration: newRow ? 170 : 110, easing: Easing.out(Easing.quad), useNativeDriver: true });
    move.start();
    return () => move.stop();
  }, [at, x, y]);
  useEffect(() => {
    const step = (toValue: number, duration: number) => Animated.timing(wiggle, { toValue, duration, easing: Easing.inOut(Easing.quad), useNativeDriver: true });
    const loop = Animated.loop(busy ? Animated.sequence([step(1, 90), step(-1, 110), step(0.4, 70), step(0, 60)]) : Animated.sequence([step(0.5, 900), step(0, 900)]));
    loop.start();
    return () => loop.stop();
  }, [busy, wiggle]);
  return (
    <Animated.View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={{ position: "absolute", left: 0, top: 0, transform: [...at.getTranslateTransform()] }}>
      <Animated.View
        style={{
          marginLeft: 1, marginTop: -5,
          transform: [
            { translateY: wiggle.interpolate({ inputRange: [-1, 1], outputRange: [2.5, -2.5] }) },
            { rotate: wiggle.interpolate({ inputRange: [-1, 1], outputRange: ["-13deg", "13deg"] }) },
          ],
        }}
      >
        <Pencil size={25} strokeWidth={2} color={color} fill={PENCIL_WOOD} />
      </Animated.View>
    </Animated.View>
  );
}

type PenState = "writing" | "resting";
// The last couple of words are lighter, like ink that hasn't dried.
const Ink = memo(function Ink({ text, shown, colors, font, size = 21, onLines, pen }: { text: string; shown: number; colors: Palette; font?: string; size?: number; onLines?: (widths: number[]) => void; pen?: PenState }) {
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null);
  const tokens = useMemo(() => tokenize(text), [text]);
  const writing = shown < tokens.length;
  const dry = writing ? Math.max(0, shown - 2) : tokens.length;
  const measure = onLines || pen ? (e: NativeSyntheticEvent<TextLayoutEventData>) => {
    const { lines } = e.nativeEvent;
    onLines?.(lines.map((l) => l.width));
    const end = lines[lines.length - 1];
    if (end) setTip((old) => (old && old.x === end.x + end.width && old.y === end.y ? old : { x: end.x + end.width, y: end.y }));
  } : undefined;
  return (
    <View>
      <Text
        style={{ fontFamily: font, fontSize: size, lineHeight: LINE, color: colors.ink, includeFontPadding: false }}
        onTextLayout={measure}
      >
        {tokens.slice(0, dry).join("").trimStart()}
        {writing && <Text style={{ color: colors.wet }}>{dry === 0 ? tokens.slice(dry, shown).join("").trimStart() : tokens.slice(dry, shown).join("")}</Text>}
      </Text>
      {pen && tip && <WritingPencil x={tip.x} y={tip.y} busy={pen === "writing"} color={colors.ink} />}
    </View>
  );
});

function Rules({ height, colors }: { height: number; colors: Palette }) {
  const row = useRowHeight();
  const count = Math.ceil(height / row);
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      {Array.from({ length: count }, (_, i) => (
        <View key={i} style={{ position: "absolute", left: 0, right: 0, top: (i + 1) * row - 5, height: 1, backgroundColor: colors.rule }} />
      ))}
      <View style={{ position: "absolute", top: 0, bottom: 0, left: MARGIN - 8, width: 1.5, backgroundColor: colors.margin }} />
    </View>
  );
}

export function Sheet({ children, colors, minHeight = 0 }: { children: React.ReactNode; colors: Palette; minHeight?: number }) {
  const [height, setHeight] = useState(minHeight);
  return (
    <View style={{ minHeight, backgroundColor: colors.paper, overflow: "hidden" }} onLayout={(e) => setHeight(e.nativeEvent.layout.height)}>
      <Rules height={Math.max(height, minHeight)} colors={colors} />
      {children}
    </View>
  );
}

// A page that follows the pen, and stops following while the reader has scrolled up.
function ScrollingSheet({ children, colors }: { children: React.ReactNode; colors: Palette }) {
  const scroller = useRef<ScrollView>(null);
  const follow = useRef(true);
  const [viewport, setViewport] = useState(0);
  const settle = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    follow.current = contentSize.height - contentOffset.y - layoutMeasurement.height < LINE * 2;
  };
  return (
    <ScrollView
      ref={scroller}
      style={{ flex: 1, backgroundColor: colors.paper }}
      onLayout={(e) => setViewport(e.nativeEvent.layout.height)}
      onScrollBeginDrag={() => { follow.current = false; }}
      onScrollEndDrag={settle}
      onMomentumScrollEnd={settle}
      onContentSizeChange={() => { if (follow.current) scroller.current?.scrollToEnd({ animated: true }); }}
      showsVerticalScrollIndicator={false}
    >
      <Sheet colors={colors} minHeight={viewport}>{children}</Sheet>
    </ScrollView>
  );
}

// A heavier rule between the transcript and the notes.
function Divider({ colors }: { colors: Palette }) {
  return <View style={{ height: 2, backgroundColor: colors.divide }} />;
}

// Names the page below it, like a divider tab in a binder. It stays put while the page scrolls.
function PageLabel({ text, colors, font }: { text: string; colors: Palette; font?: string }) {
  return (
    <View accessibilityRole="header" style={{ backgroundColor: colors.tab, borderBottomWidth: 1, borderBottomColor: colors.divide, paddingLeft: MARGIN, paddingRight: 10, paddingVertical: 3 }}>
      <Text style={{ fontFamily: font, fontSize: 20, lineHeight: 26, color: colors.ink, includeFontPadding: false }}>{text}</Text>
    </View>
  );
}

/** One handwritten piece of text, exactly on the rules. */
export function Handwriting({ children, color, size = 21, numberOfLines, font }: { children: React.ReactNode; color: string; size?: number; numberOfLines?: number; font?: string }) {
  return <Text numberOfLines={numberOfLines} style={{ fontFamily: font, fontSize: size, lineHeight: LINE, color, includeFontPadding: false }}>{children}</Text>;
}

/** Paper colour, so the screen around the page can match it. */
export function paperColor(isDark?: boolean): string {
  return (isDark ? DARK : LIGHT).paper;
}

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

type TranscriptProps = {
  segments: NotebookSegment[]; nameOf: (speaker: string) => string; penOf: (speaker: string) => number;
  colors: Palette; pens: string[]; font?: string; animate: boolean;
};
function TranscriptLines({ segments: pieces, nameOf, penOf, colors, pens, font, animate }: TranscriptProps) {
  // The server can split one person's sentence into pieces. Write everything they say in a row as one paragraph.
  const segments = useMemo(() => {
    const turns: NotebookSegment[] = [];
    for (const p of pieces) {
      const last = turns[turns.length - 1];
      if (last?.speaker === p.speaker) last.text = `${last.text} ${p.text.trim()}`;
      else turns.push({ speaker: p.speaker, start: p.start, text: p.text.trim() });
    }
    return turns;
  }, [pieces]);
  const counts = useMemo(() => segments.map((s) => tokenize(s.text).length), [segments]);
  const total = counts.reduce((a, b) => a + b, 0);
  const written = usePen(total, WRITE_MS, animate);
  let penAt = -1;
  if (animate) for (let i = 0, start = 0; i < counts.length && start < written; start += counts[i], i++) penAt = i;
  let before = 0;
  return (
    <>
      {segments.map((seg, i) => {
        const shown = Math.max(0, Math.min(counts[i], written - before));
        before += counts[i];
        if (shown === 0) return null;
        const newVoice = i === 0 || segments[i - 1].speaker !== seg.speaker;
        return (
          <View key={i}>
            {newVoice && (
              <View style={{ flexDirection: "row" }}>
                <Text style={{ width: MARGIN - 8, textAlign: "center", fontFamily: font, fontSize: 14, lineHeight: LINE, color: colors.faint, includeFontPadding: false }}>{clock(seg.start)}</Text>
                <Text style={{ marginLeft: 8, flex: 1, fontFamily: font, fontSize: 19, lineHeight: LINE, color: pens[penOf(seg.speaker) % pens.length], includeFontPadding: false }}>{nameOf(seg.speaker)}</Text>
              </View>
            )}
            <View style={{ paddingLeft: MARGIN, paddingRight: 10 }}>
              <Ink text={seg.text.trim()} shown={shown} colors={colors} font={font} pen={i !== penAt ? undefined : written < total ? "writing" : "resting"} />
            </View>
          </View>
        );
      })}
    </>
  );
}

type NoteLine = { kind: "heading" | "point" | "detail" | "task"; text: string };
function parseNotes(notes: string): NoteLine[] {
  const lines: NoteLine[] = [];
  let tasks = false;
  for (const raw of notes.split("\n")) {
    const clean = raw.replace(/\*\*|__|`/g, "");
    if (!clean.trim()) continue;
    const bullet = clean.match(/^(\s*)(?:[-*•–]|\d+[.)])\s+(.*)$/);
    if (bullet) {
      lines.push({ kind: tasks ? "task" : bullet[1].length >= 2 ? "detail" : "point", text: bullet[2].trim() });
    } else {
      const text = clean.replace(/^#+\s*/, "").trim();
      tasks = /^action items\b/i.test(text);
      lines.push({ kind: "heading", text: text.replace(/^topic:\s*/i, "").replace(/:$/, "") });
    }
  }
  // When every task has the same unnamed owner ("Speaker 1", "Listener"), it says nothing useful, so leave it off.
  const owner = /^(?:[^\s\d]+ \d+|listeners?|students?|audience|everyone|all)\s*[—–-]\s+/i;
  const owners = new Set(lines.filter((l) => l.kind === "task").map((l) => l.text.match(owner)?.[0] ?? ""));
  if (owners.size === 1) {
    for (const l of lines) if (l.kind === "task") l.text = l.text.replace(owner, "");
  }
  // Drop sections that only say "None".
  const empty = (l?: NoteLine) => !!l && l.kind !== "heading" && /^(none|n\/a)( (yet|stated|mentioned|identified|noted))?\.?$/i.test(l.text);
  return lines.filter((l, i) => !empty(l) && !(l.kind === "heading" && empty(lines[i + 1]) && (!lines[i + 2] || lines[i + 2].kind === "heading")));
}

function sharedStart(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

// Pen strokes that sweep along measured lines of text, one line after the other, as `progress` goes from 0 to 1.
function Strokes({ widths, progress, color, height, rise, pad = 0 }: { widths: number[]; progress: Animated.Value; color: string; height: number; rise: number; pad?: number }) {
  const row = useRowHeight();
  return (
    <>
      {widths.map((w, i) => (
        <Animated.View
          key={i}
          pointerEvents="none"
          style={{
            position: "absolute", left: -pad, top: (i + 1) * row - rise, height, borderRadius: 3, backgroundColor: color,
            width: progress.interpolate({ inputRange: [i / widths.length, (i + 1) / widths.length], outputRange: [0, w + pad * 2], extrapolate: "clamp" }),
          }}
        />
      ))}
    </>
  );
}

function useLineWidths() {
  const [widths, setWidths] = useState<number[]>([]);
  const measure = useRef((next: number[]) => setWidths((old) => (old.join() === next.join() ? old : next))).current;
  return { widths, measure };
}

// The highlighter runs once the heading is written.
function Marker({ widths, animate, color }: { widths: number[]; animate: boolean; color: string }) {
  const sweep = useRef(new Animated.Value(animate ? 0 : 1)).current;
  useEffect(() => {
    if (animate) Animated.timing(sweep, { toValue: 1, duration: 450 * widths.length, useNativeDriver: false }).start();
  }, [animate, sweep, widths.length]);
  return <Strokes widths={widths} progress={sweep} color={color} height={15} rise={20} pad={4} />;
}

// A to-do box. Ticking it pops in a check mark, then the pen crosses the line out.
function Task({ text, shown, checked, onToggle, colors, pens, font, pen }: { text: string; shown: number; checked: boolean; onToggle?: () => void; colors: Palette; pens: string[]; font?: string; pen?: PenState }) {
  const { widths, measure } = useLineWidths();
  const tick = useRef(new Animated.Value(checked ? 1 : 0)).current;
  const strike = useRef(new Animated.Value(checked ? 1 : 0)).current;
  const settled = useRef(checked);
  useEffect(() => {
    if (settled.current === checked) return;
    settled.current = checked;
    if (checked) {
      Animated.parallel([
        Animated.spring(tick, { toValue: 1, friction: 4, tension: 160, useNativeDriver: true }),
        Animated.timing(strike, { toValue: 1, delay: 140, duration: 280 * Math.max(1, widths.length), easing: Easing.out(Easing.quad), useNativeDriver: false }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(tick, { toValue: 0, duration: 120, useNativeDriver: true }),
        Animated.timing(strike, { toValue: 0, duration: 160, useNativeDriver: false }),
      ]).start();
    }
  }, [checked, strike, tick, widths.length]);
  return (
    <Pressable
      onPress={onToggle}
      disabled={!onToggle}
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      accessibilityLabel={text}
      style={{ flexDirection: "row", paddingLeft: MARGIN + 2, paddingRight: 10 }}
    >
      <View style={{ width: 26, height: LINE, justifyContent: "center" }}>
        <View style={{ width: 16, height: 16, borderWidth: 1.5, borderRadius: 3, borderColor: checked ? pens[2] : pens[1] }} />
        <Animated.View style={{ position: "absolute", left: -1, top: 1, opacity: tick, transform: [{ scale: tick }, { rotate: "-6deg" }] }}>
          <Check size={25} strokeWidth={3.2} color={pens[2]} />
        </Animated.View>
      </View>
      <View style={{ flex: 1, opacity: checked ? 0.6 : 1 }}>
        <Ink text={text} shown={shown} colors={colors} font={font} onLines={measure} pen={pen} />
        <Strokes widths={widths} progress={strike} color={pens[2]} height={2} rise={15} />
      </View>
    </Pressable>
  );
}

function Heading({ text, shown, done, colors, font, animate, pen }: { text: string; shown: number; done: boolean; colors: Palette; font?: string; animate: boolean; pen?: PenState }) {
  const { widths, measure } = useLineWidths();
  return (
    <View style={{ paddingLeft: MARGIN, paddingRight: 10, flexDirection: "row" }}>
      <View style={{ flexShrink: 1 }}>
        {done && widths.length > 0 && <Marker widths={widths} animate={animate} color={colors.marker} />}
        <Ink text={text} shown={shown} colors={colors} font={font} size={23} onLines={measure} pen={pen} />
      </View>
    </View>
  );
}

type TaskProps = { doneTasks?: string[]; onToggleTask?: (task: string) => void };
type NotesProps = TaskProps & { notes: string; colors: Palette; pens: string[]; font?: string; animate: boolean };
function NoteLines({ notes, colors, pens, font, animate, doneTasks, onToggleTask }: NotesProps) {
  // Notes come back rewritten in full each time. Keep the part of every line that hasn't changed, write only the rest.
  const last = useRef<{ notes: string; lines: NoteLine[]; kept: number[] }>({ notes: "", lines: [], kept: [] });
  if (last.current.notes !== notes) {
    const old = last.current.lines.map((l) => tokenize(l.text));
    const lines = parseNotes(notes);
    const kept = lines.map((l) => {
      const words = tokenize(l.text);
      return old.reduce((best, o) => Math.max(best, sharedStart(words, o)), 0);
    });
    last.current = { notes, lines, kept };
  }
  const { lines, kept } = last.current;
  const counts = useMemo(() => lines.map((l) => tokenize(l.text).length), [lines]);
  const fresh = counts.reduce((sum, c, i) => sum + c - kept[i], 0);
  const written = usePen(fresh, NOTES_WRITE_MS, animate, notes);
  let penAt = -1;
  if (animate) {
    for (let i = 0, start = 0; i < lines.length && start < written; start += counts[i] - kept[i], i++) if (counts[i] > kept[i]) penAt = i;
    if (penAt < 0 && fresh === 0) penAt = lines.length - 1;
  }
  const penFor = (i: number): PenState | undefined => (i !== penAt ? undefined : written < fresh ? "writing" : "resting");
  let before = 0;
  return (
    <>
      {lines.map((line, i) => {
        const add = Math.max(0, Math.min(counts[i] - kept[i], written - before));
        before += counts[i] - kept[i];
        const shown = animate ? kept[i] + add : counts[i];
        if (shown === 0) return null;
        const done = shown >= counts[i];
        if (line.kind === "heading") {
          return <Heading key={i} text={line.text} shown={shown} done={done} colors={colors} font={font} animate={animate} pen={penFor(i)} />;
        }
        if (line.kind === "task") {
          return (
            <Task
              key={i} text={line.text} shown={shown} colors={colors} pens={pens} font={font} pen={penFor(i)}
              checked={!!doneTasks?.includes(line.text)}
              onToggle={onToggleTask && (() => onToggleTask(line.text))}
            />
          );
        }
        return (
          <View key={i} style={{ flexDirection: "row", paddingLeft: MARGIN + (line.kind === "detail" ? 20 : 2), paddingRight: 10 }}>
            <View style={{ width: 18, height: LINE, justifyContent: "center" }}>
              {line.kind === "detail"
                ? <View style={{ width: 8, height: 1.5, backgroundColor: colors.faint }} />
                : <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: pens[0] }} />}
            </View>
            <View style={{ flex: 1 }}>
              <Ink text={line.text} shown={shown} colors={colors} font={font} size={line.kind === "detail" ? 19 : 21} pen={penFor(i)} />
            </View>
          </View>
        );
      })}
    </>
  );
}

function Hint({ text, colors, font }: { text: string; colors: Palette; font?: string }) {
  return <Text style={{ paddingLeft: MARGIN, paddingRight: 10, fontFamily: font, fontSize: 20, lineHeight: LINE, color: colors.faint, includeFontPadding: false }}>{text}</Text>;
}

type SharedProps = { segments: NotebookSegment[]; notes: string; isDark?: boolean; nameOf: (speaker: string) => string; penOf: (speaker: string) => number; transcriptLabel?: string; notesLabel?: string };

/** Recording view: transcript on the top page, notes on the bottom page, both being written. */
export function LiveNotebook({ segments, notes, isDark, nameOf, penOf, transcriptLabel, notesLabel, listeningText, notesHint }: SharedProps & { listeningText: string; notesHint: string }) {
  const font = useHandwriting();
  const colors = isDark ? DARK : LIGHT;
  const pens = isDark ? PENS_DARK : PENS_LIGHT;
  return (
    <View style={{ flex: 1, backgroundColor: colors.paper }}>
      <View style={{ flex: 5 }}>
        {!!transcriptLabel && <PageLabel text={transcriptLabel} colors={colors} font={font} />}
        <ScrollingSheet colors={colors}>
          {segments.length
            ? <TranscriptLines segments={segments} nameOf={nameOf} penOf={penOf} colors={colors} pens={pens} font={font} animate />
            : <Hint text={listeningText} colors={colors} font={font} />}
        </ScrollingSheet>
      </View>
      <Divider colors={colors} />
      <View style={{ flex: 6 }}>
        {!!notesLabel && <PageLabel text={notesLabel} colors={colors} font={font} />}
        <ScrollingSheet colors={colors}>
          {notes ? <NoteLines notes={notes} colors={colors} pens={pens} font={font} animate /> : <Hint text={notesHint} colors={colors} font={font} />}
        </ScrollingSheet>
      </View>
    </View>
  );
}

/** Saved recording: the same pages, already written. */
export function SavedNotebook({ segments, notes, isDark, nameOf, penOf, transcriptLabel, notesLabel, doneTasks, onToggleTask }: SharedProps & TaskProps) {
  const font = useHandwriting();
  const colors = isDark ? DARK : LIGHT;
  const pens = isDark ? PENS_DARK : PENS_LIGHT;
  return (
    <View>
      {!!notes && (
        <>
          {!!notesLabel && <PageLabel text={notesLabel} colors={colors} font={font} />}
          <Sheet colors={colors}><NoteLines notes={notes} colors={colors} pens={pens} font={font} animate={false} doneTasks={doneTasks} onToggleTask={onToggleTask} /></Sheet>
          <Divider colors={colors} />
        </>
      )}
      {!!transcriptLabel && <PageLabel text={transcriptLabel} colors={colors} font={font} />}
      <Sheet colors={colors}><TranscriptLines segments={segments} nameOf={nameOf} penOf={penOf} colors={colors} pens={pens} font={font} animate={false} /></Sheet>
    </View>
  );
}
