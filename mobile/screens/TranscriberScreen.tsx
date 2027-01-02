import React, { useState, useRef, useEffect } from "react";
import {
  View, ScrollView, Alert, Share, Linking,
  ActivityIndicator, TextInput, TouchableOpacity, Pressable, Platform, Modal,
} from "react-native";
import {
  Text, Card, Button, Surface, useTheme, IconButton, Divider,
} from "react-native-paper";
import { Square, Share2, Trash2, EllipsisVertical, Pencil, AudioLines, Play, Pause, Radio } from "lucide-react-native";
import Slider from "@react-native-community/slider";
import { Audio } from "expo-av";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import FloatingHamburger from "../components/FloatingHamburger";
import UsageMeter from "../components/UsageMeter";
import { Handwriting, LiveNotebook, SavedNotebook, Sheet, paperColor, useNotebook } from "../components/Notebook";
import { translationsFor, useAppLanguage } from "../i18n";

import { WORKER_URL } from "../lib/config";
import { LIVE_MAX_AUDIO_BYTES, LIVE_MAX_REFRESHES, LIVE_MAX_SESSION_MS, LIVE_NOTES_EARLY_MS, LIVE_NOTES_EARLY_WINDOW_MS, LIVE_NOTES_LATE_MS, LIVE_FINAL_TIMEOUT_MS, LIVE_FRESH_NOTES_MAX_CHARS, LIVE_REQUEST_TIMEOUT_MS, LIVE_REFRESH_MS } from "../lib/liveConfig";
import { getDeviceId } from "../lib/device";
import appsFlyer from "react-native-appsflyer";
const HISTORY_KEY = "freesurf-transcriber-history";
const SPEAKER_COLORS = ["#5b8cff", "#78e6c4", "#f0a060", "#c084fc", "#60c0f0"];
let firstTranscriptionSent = false;

type Props = { isLoggedIn: boolean; aiConsent: boolean; onReviewAiConsent: () => void; onSignIn: () => void; navigation?: any; isDark?: boolean; onToggleTheme?: () => void; };

type Segment = { speaker: string; start: number; end: number; text: string; };
type HistoryEntry = { id: string; title: string; text: string; segments?: Segment[]; notes?: string; doneTasks?: string[]; speakerNames?: Record<string, string>; audioUri?: string; date: number; };

const LIVE_RECORDING_OPTIONS: Audio.RecordingOptions = {
  isMeteringEnabled: true,
  android: {
    extension: ".aac",
    outputFormat: Audio.AndroidOutputFormat.AAC_ADTS,
    audioEncoder: Audio.AndroidAudioEncoder.AAC,
    sampleRate: 16000,
    numberOfChannels: 1,
    bitRate: 64000,
  },
  ios: {
    extension: ".wav",
    outputFormat: Audio.IOSOutputFormat.LINEARPCM,
    audioQuality: Audio.IOSAudioQuality.HIGH,
    sampleRate: 16000,
    numberOfChannels: 1,
    bitRate: 256000,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  web: {
    mimeType: "audio/webm",
    bitsPerSecond: 64000,
  },
};


const MIN_SPEAKER_SECONDS = 0.6;

function overlapSeconds(a: Segment, b: Segment): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

// Live audio usually stops mid-sentence, and the note taker fills in the rest with guesses. Leave out the
// unfinished last sentence; it arrives with the next refresh.
function finishedSentences(transcript: string): string {
  const ends = [...transcript.matchAll(/(?<![.…])[.!?。！？।؟](?![.\d])/g)];
  const last = ends[ends.length - 1];
  if (last) return transcript.slice(0, (last.index ?? 0) + 1);
  return /(\.\.\.|…)\s*$/.test(transcript) || transcript.length < 200 ? "" : transcript;
}

// A stalled request must not block every later live refresh, so each one has a time limit.
async function postJson(path: string, body: unknown, timeoutMs: number): Promise<{ res: Response; data: any }> {
  const deviceId = await getDeviceId();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${WORKER_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Device-Id": deviceId },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return { res, data: await res.json() };
  } finally {
    clearTimeout(timer);
  }
}

// Every refresh transcribes the recording from the start, so its pieces replace the earlier ones they cover.
// The server may number the voices differently each time: give each voice the label it already had, and never
// give two voices the same label.
function mergeLiveSegments(previous: Segment[], incoming: Segment[]): Segment[] {
  if (!incoming.length) return previous;
  const talk = new Map<string, number>();
  for (const s of incoming) talk.set(s.speaker, (talk.get(s.speaker) || 0) + (s.end - s.start));
  // A voice heard for only an instant is a cough or a stray sound: leave it with whoever was talking nearest.
  const real = (speaker: string) => talk.size === 1 || (talk.get(speaker) || 0) >= MIN_SPEAKER_SECONDS;
  const middle = (s: Segment) => (s.start + s.end) / 2;
  const voices = incoming.filter(s => real(s.speaker));
  const pieces = !voices.length ? incoming : incoming.map(s => {
    if (real(s.speaker)) return s;
    const nearest = voices.reduce((a, b) => (Math.abs(middle(b) - middle(s)) < Math.abs(middle(a) - middle(s)) ? b : a));
    return { ...s, speaker: nearest.speaker };
  });

  const pairs: { voice: string; label: string; shared: number }[] = [];
  for (const voice of new Set(pieces.map(s => s.speaker))) {
    for (const label of new Set(previous.map(p => p.speaker))) {
      let shared = 0;
      for (const s of pieces) if (s.speaker === voice) for (const p of previous) if (p.speaker === label) shared += overlapSeconds(s, p);
      if (shared >= 0.35) pairs.push({ voice, label, shared });
    }
  }
  const labels = new Map<string, string>();
  const taken = new Set<string>();
  for (const { voice, label } of pairs.sort((a, b) => b.shared - a.shared)) {
    if (labels.has(voice) || taken.has(label)) continue;
    labels.set(voice, label);
    taken.add(label);
  }
  const covers = (s: Segment, p: Segment) => {
    const shared = overlapSeconds(p, s);
    return shared > 0.35 || shared > (p.end - p.start) / 2 || Math.abs(p.start - s.start) < 0.25;
  };
  const kept = previous.filter(p => !pieces.some(s => covers(s, p)));
  for (const p of kept) taken.add(p.speaker);
  let next = 0;
  for (const s of [...pieces].sort((a, b) => a.start - b.start)) {
    if (labels.has(s.speaker)) continue;
    let label = "";
    do label = `SPEAKER_${String(next++).padStart(2, "0")}`; while (taken.has(label));
    labels.set(s.speaker, label);
    taken.add(label);
  }
  return [...kept, ...pieces.map(s => ({ ...s, speaker: labels.get(s.speaker) || s.speaker }))].sort((a, b) => a.start - b.start);
}

export default function TranscriberScreen({ isLoggedIn, aiConsent, onReviewAiConsent, onSignIn, navigation, isDark, onToggleTheme }: Props) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const topPad = insets.top + 12;
  // Keeps the Record/Stop button above the phone's own back/home buttons or gesture bar.
  const bottomPad = Math.max(insets.bottom + 16, 40);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [resultMenuOpen, setResultMenuOpen] = useState(false);
  const [playingAudioId, setPlayingAudioId] = useState<string | null>(null);
  const [isPlayingAudio, setIsPlayingAudio] = useState(false);
  const audioSoundRef = useRef<Audio.Sound | null>(null);
  const isSeekingRef = useRef(false);
  const [audioPos, setAudioPos] = useState(0);   // ms
  const [audioDur, setAudioDur] = useState(0);   // ms (0 until loaded)
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [isLive, setIsLive] = useState(false);
  const [liveElapsed, setLiveElapsed] = useState(0);
  const [notes, setNotes] = useState("");
  const [notesBusy, setNotesBusy] = useState(false);
  const [showAiExplainer, setShowAiExplainer] = useState(false);
  const [editingSpeaker, setEditingSpeaker] = useState<{ entryId: string; speaker: string } | null>(null);
  const [speakerDraft, setSpeakerDraft] = useState("");

  const recordingRef = useRef<Audio.Recording | null>(null);
  const liveActiveRef = useRef(false);
  const liveStartedAtRef = useRef(0);
  const liveRefreshesRef = useRef(0);
  const liveBusyRef = useRef(false);
  const liveLastBilledAtRef = useRef(0);
  const liveSegmentsRef = useRef<Segment[]>([]);
  const notesBusyRef = useRef(false);
  const notesLastAtRef = useRef(0);
  const notesRef = useRef("");
  const liveTimerRef = useRef<any>(null);
  const liveRefreshRef = useRef<any>(null);
  const { lang } = useAppLanguage();
  const T = translationsFor(lang);
  const book = useNotebook(isDark);

  useEffect(() => { loadHistory(); }, []);
  useEffect(() => () => {
    if (liveTimerRef.current) clearInterval(liveTimerRef.current);
    if (liveRefreshRef.current) clearInterval(liveRefreshRef.current);
  }, []);
  async function loadHistory() {
    try {
      const raw = await AsyncStorage.getItem(HISTORY_KEY);
      if (raw) setHistory(JSON.parse(raw));
    } catch {}
  }
  async function saveHistory(items: HistoryEntry[]) {
    setHistory(items);
    await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify(items));
  }

  async function startLiveRecording() {
    if (isLive || isProcessing) return;
    if (!aiConsent) {
      setShowAiExplainer(true);
      return;
    }
    try {
      let perm = await Audio.getPermissionsAsync();
      if (perm.status !== "granted") {
        const alreadyDenied = Platform.OS === "ios" ? perm.status === "denied" : perm.canAskAgain === false;
        if (alreadyDenied) {
          // The system won't ask twice, so Settings is the only way back.
          Alert.alert(T.micOffTitle, T.micOffBody, [
            { text: T.cancel, style: "cancel" },
            { text: T.openSettings, onPress: () => { void Linking.openSettings(); } },
          ]);
          return;
        }
        // Straight to the system prompt. App Review 5.1.1(iv): no custom message before it.
        perm = await Audio.requestPermissionsAsync();
        if (perm.status !== "granted") return;
      }
    } catch (e: any) {
      Alert.alert(T.errorTitle, e?.message || T.couldNotStartRecording);
      return;
    }
    await beginLiveRecording();
  }
  async function beginLiveRecording() {
    try {
      await Audio.setAudioModeAsync({ allowsRecordingIOS: true, playsInSilentModeIOS: true });
      const { recording } = await Audio.Recording.createAsync(LIVE_RECORDING_OPTIONS, null, 500);
      recordingRef.current = recording;
      liveActiveRef.current = true;
      liveStartedAtRef.current = Date.now();
      liveLastBilledAtRef.current = Date.now();
      liveRefreshesRef.current = 0;
      liveBusyRef.current = false;
      setLiveElapsed(0);
      liveSegmentsRef.current = [];
      notesLastAtRef.current = 0;
      notesBusyRef.current = false;
      notesRef.current = "";
      setNotes("");
      setNotesBusy(false);
      setResult({ segments: [], text: "" });
      setIsLive(true);
      liveTimerRef.current = setInterval(() => {
        setLiveElapsed(Math.floor((Date.now() - liveStartedAtRef.current) / 1000));
      }, 1000);
      liveRefreshRef.current = setInterval(() => { void refreshLive(); }, LIVE_REFRESH_MS);
    } catch (e: any) {
      console.error("[Transcriber] Live record error:", e?.message ?? e);
      Alert.alert(T.errorTitle, e?.message || T.couldNotStartRecording);
    }
  }
  async function refreshLive() {
    if (!liveActiveRef.current || liveBusyRef.current) return;
    if (Date.now() - liveStartedAtRef.current >= LIVE_MAX_SESSION_MS || liveRefreshesRef.current >= LIVE_MAX_REFRESHES) {
      Alert.alert(T.errorTitle, "Live session limit reached.");
      await stopLiveRecording();
      return;
    }
    const rec = recordingRef.current;
    const uri = rec?.getURI();
    if (!uri) return;
    liveBusyRef.current = true;
    try {
      const info = await FileSystem.getInfoAsync(uri);
      if (!info.exists) return;
      if (typeof info.size === "number" && info.size > LIVE_MAX_AUDIO_BYTES) {
        Alert.alert(T.errorTitle, "Live session too large.");
        await stopLiveRecording();
        return;
      }
      const base64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
      const refreshStartedAt = Date.now();
      if (base64.length > Math.ceil(LIVE_MAX_AUDIO_BYTES * 1.4)) {
        Alert.alert(T.errorTitle, "Live session too large.");
        await stopLiveRecording();
        return;
      }
      const newAudioSeconds = Math.max(1, Math.ceil((Date.now() - liveLastBilledAtRef.current) / 1000));
      const { res, data } = await postJson("/api/transcribe", { audio_base64: base64, language: lang }, LIVE_REQUEST_TIMEOUT_MS);
      if (!res.ok) {
        if (res.status === 429) {
          Alert.alert(T.errorTitle, data.error || "Live limit reached.");
          await stopLiveRecording();
          return;
        }
        throw new Error(data.error || `Transcription failed (${res.status})`);
      }
      if (!liveActiveRef.current) return;
      liveRefreshesRef.current += 1;
      liveLastBilledAtRef.current = Date.now();
      const merged = mergeLiveSegments(liveSegmentsRef.current, data.segments || []);
      liveSegmentsRef.current = merged;
      console.log("[Transcriber] Live refresh", {
        base64Chars: base64.length,
        ms: Date.now() - refreshStartedAt,
        duration: data.duration,
        incomingSegments: data.segments?.length ?? 0,
        incomingSpeakers: new Set((data.segments || []).map((s: Segment) => s.speaker)).size,
        keptSegments: merged.length,
        keptSpeakers: new Set(merged.map((s: Segment) => s.speaker)).size,
        firstStart: data.segments?.[0]?.start,
        lastEnd: data.segments?.length ? data.segments[data.segments.length - 1].end : null,
      });
      setResult({ ...data, segments: merged, text: merged.map((s: Segment) => s.text).join(" ") });
      const elapsed = Date.now() - liveStartedAtRef.current;
      const interval = elapsed < LIVE_NOTES_EARLY_WINDOW_MS ? LIVE_NOTES_EARLY_MS : LIVE_NOTES_LATE_MS;
      if (Date.now() - notesLastAtRef.current >= interval) void refreshNotes();
    } catch (e: any) {
      console.warn("[Transcriber] Live refresh error:", e?.message ?? e);
    } finally {
      liveBusyRef.current = false;
    }
  }
  async function refreshNotes() {
    if (!liveActiveRef.current || notesBusyRef.current) return;
    const transcript = finishedSentences(formatBySpeaker(liveSegmentsRef.current).trim());
    if (!transcript) return;
    notesBusyRef.current = true;
    setNotesBusy(true);
    try {
      const { res, data } = await postJson("/api/notes", { transcript, previous_notes: notesRef.current, language: lang }, LIVE_REQUEST_TIMEOUT_MS);
      if (!res.ok) throw new Error(data.error || `Note taker failed (${res.status})`);
      if (!liveActiveRef.current) return;
      const nextNotes = String(data.notes || "").trim();
      notesRef.current = nextNotes;
      setNotes(nextNotes);
      notesLastAtRef.current = Date.now();
    } catch (e: any) {
      console.warn("[Transcriber] Notes refresh error:", e?.message ?? e);
    } finally {
      notesBusyRef.current = false;
      setNotesBusy(false);
    }
  }
  // The last live refresh can be several seconds old, or have failed. Read the finished recording once
  // more so the saved transcript and notes include the ending. If this fails, the live version is kept.
  async function finishLiveTranscript(uri: string) {
    try {
      const base64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
      const { res, data } = await postJson("/api/transcribe", { audio_base64: base64, language: lang }, LIVE_FINAL_TIMEOUT_MS);
      if (!res.ok || !data.segments?.length) return;
      liveSegmentsRef.current = mergeLiveSegments(liveSegmentsRef.current, data.segments);
      const transcript = formatBySpeaker(liveSegmentsRef.current).trim();
      // Live notes can hold guesses made from half-heard sentences. A short recording is written up fresh.
      const previousNotes = transcript.length <= LIVE_FRESH_NOTES_MAX_CHARS ? "" : notesRef.current;
      const notesReply = await postJson("/api/notes", { transcript, previous_notes: previousNotes, language: lang }, LIVE_FINAL_TIMEOUT_MS);
      const finalNotes = String(notesReply.data?.notes || "").trim();
      if (notesReply.res.ok && finalNotes) notesRef.current = finalNotes;
    } catch (e: any) {
      console.warn("[Transcriber] Final pass error:", e?.message ?? e);
    }
  }
  async function saveLiveTranscript(uri: string) {
    if (liveSegmentsRef.current.length) {
      setIsProcessing(true);
      setIsSaving(true);
      await finishLiveTranscript(uri);
    }
    const segments = liveSegmentsRef.current;
    const text = segments.map(s => s.text).join(" ").trim() || String(result?.text || "").trim();
    if (!segments.length && !text) {
      await transcribeAudio(uri, uri);
      return;
    }
    setIsProcessing(true);
    setIsSaving(true);
    try {
      const savedAudioUri = await copyAudioToLibrary(uri);
      const entry: HistoryEntry = {
        id: Date.now().toString(),
        title: T.untitled,
        text,
        segments,
        notes: notesRef.current || undefined,
        audioUri: savedAudioUri,
        date: Date.now(),
      };
      await saveHistory([entry, ...history].slice(0, 50));
      setExpandedId(entry.id);
      liveSegmentsRef.current = [];
      notesRef.current = "";
      setNotes("");
      setResult(null);
    } catch (e: any) {
      Alert.alert(T.errorTitle, e?.message || T.transcriptionFailed);
    } finally {
      setIsProcessing(false);
      setIsSaving(false);
    }
  }
  async function stopLiveRecording() {
    if (!liveActiveRef.current) return;
    liveActiveRef.current = false;
    setIsLive(false);
    if (liveTimerRef.current) clearInterval(liveTimerRef.current);
    if (liveRefreshRef.current) clearInterval(liveRefreshRef.current);
    liveTimerRef.current = null;
    liveRefreshRef.current = null;
    const rec = recordingRef.current;
    recordingRef.current = null;
    if (!rec) return;
    try {
      await rec.stopAndUnloadAsync();
      const uri = rec.getURI();
      if (uri) await saveLiveTranscript(uri);
    } catch {
      Alert.alert(T.errorTitle, T.couldNotStopRecording);
    }
  }
  async function copyAudioToLibrary(sourceUri: string): Promise<string | undefined> {
    const audioDir = FileSystem.documentDirectory + "transcriber-audio/";
    await FileSystem.makeDirectoryAsync(audioDir, { intermediates: true }).catch(() => {});
    if (!sourceUri || sourceUri.startsWith(audioDir)) return undefined;
    const ext = (sourceUri.split(".").pop() || "m4a").split("?")[0] || "m4a";
    const destUri = audioDir + `recording-${Date.now()}.${ext}`;
    try {
      await FileSystem.copyAsync({ from: sourceUri, to: destUri });
      return destUri;
    } catch {
      return undefined;
    }
  }

  async function transcribeAudio(audioUri: string, originalUri?: string) {
    setIsProcessing(true);
    setResult(null);
    try {
      const base64 = await FileSystem.readAsStringAsync(audioUri, { encoding: FileSystem.EncodingType.Base64 });
      const deviceId = await getDeviceId();
      const res = await fetch(`${WORKER_URL}/api/transcribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Device-Id": deviceId },
        body: JSON.stringify({ audio_base64: base64, language: lang }),
      });
      const data = await res.json();
      console.log("[Transcriber] Response:", JSON.stringify(data).slice(0, 200));
      if (data.error) throw new Error(data.error);

      setResult(data);

      // First successful transcription — a stronger quality signal than install/onboarding.
      if (Platform.OS === "android" && !firstTranscriptionSent) {
        firstTranscriptionSent = true;
        try {
          appsFlyer.logEvent("first_transcription", {});
        } catch (e: any) {
          console.log("[AppsFlyer] first_transcription error:", e?.message || e);
        }
      }

      // Save audio permanently
      const sourceUri = originalUri || audioUri;
      const savedAudioUri = await copyAudioToLibrary(sourceUri);

      // Build display text
      const plainText = data.segments?.map((s: Segment) => s.text).join(" ") || data.text || "";

      // Save to history
      const entry: HistoryEntry = {
        id: Date.now().toString(),
        title: T.untitled,
        text: plainText,
        segments: data.segments || [],
        notes: notesRef.current || undefined,
        audioUri: savedAudioUri,
        date: Date.now(),
      };
      const updated = [entry, ...history].slice(0, 50);
      await saveHistory(updated);
      setExpandedId(entry.id); // show the full transcript immediately (not the collapsed preview)
      liveSegmentsRef.current = [];
      setResult(null);
    } catch (e: any) {
      const msg = e?.message || T.transcriptionFailed;
      Alert.alert(T.errorTitle, msg);
    }
    finally { setIsProcessing(false); }
  }
  async function playAudio(entry: HistoryEntry) {
    if (!entry.audioUri) return;
    if (playingAudioId === entry.id && isPlayingAudio) {
      await audioSoundRef.current?.pauseAsync();
      setIsPlayingAudio(false);
      return;
    }
    await audioSoundRef.current?.unloadAsync().catch(() => {});
    if (playingAudioId === entry.id) {
      await audioSoundRef.current?.playAsync();
      setIsPlayingAudio(true);
      return;
    }
    try {
      const { sound } = await Audio.Sound.createAsync({ uri: entry.audioUri }, { shouldPlay: true }, (status: any) => {
        if (!status) return;
        if (status.durationMillis && status.durationMillis > 0) setAudioDur(status.durationMillis);
        if (!isSeekingRef.current && typeof status.positionMillis === "number") setAudioPos(status.positionMillis);
        if (status.isLoaded && status.didJustFinish) {
          setIsPlayingAudio(false);
          setPlayingAudioId(null);
          setAudioPos(0);
        }
      });
      audioSoundRef.current = sound;
      setPlayingAudioId(entry.id);
      setAudioDur(0);
      setAudioPos(0);
      setIsPlayingAudio(true);
    } catch { Alert.alert(T.errorTitle, T.couldNotPlay); }
  }
  async function seekAudio(ms: number) {
    try { await audioSoundRef.current?.setPositionAsync(ms); } catch {}
    setAudioPos(ms);
  }
  // Seek bar shown only for the entry whose audio is currently loaded, so you can jump anywhere / to the end.
  function renderScrub(entry: HistoryEntry) {
    if (!entry.audioUri || playingAudioId !== entry.id) return null;
    const maxMs = Math.max(audioDur, 1000);
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 4 }}>
        <Text style={{ color: theme.colors.onSurfaceVariant, fontSize: 12, fontVariant: ["tabular-nums"] }}>
          {formatTime(Math.floor(audioPos / 1000))}
        </Text>
        <Slider
          style={{ flex: 1, height: 32 }}
          minimumValue={0}
          maximumValue={maxMs}
          value={audioPos}
          minimumTrackTintColor={theme.colors.primary}
          maximumTrackTintColor={theme.colors.outline}
          thumbTintColor={theme.colors.primary}
          disabled={audioDur <= 0}
          onSlidingStart={() => { isSeekingRef.current = true; }}
          onValueChange={(v) => { if (isSeekingRef.current) setAudioPos(v); }}
          onSlidingComplete={(v) => { isSeekingRef.current = false; seekAudio(v); }}
        />
        <Text style={{ color: theme.colors.onSurfaceVariant, fontSize: 12, fontVariant: ["tabular-nums"] }}>
          {formatTime(Math.floor(audioDur / 1000))}
        </Text>
      </View>
    );
  }

  async function handleShare(item: { title?: string; text?: string; segments?: Segment[]; speakerNames?: Record<string, string>; notes?: string }) {
    const parts: string[] = [];
    if (item.title?.trim()) parts.push(item.title.trim());
    const transcript = item.segments?.length ? formatBySpeaker(item.segments, item.speakerNames) : item.text || "";
    if (transcript.trim()) parts.push(transcript.trim());
    if (item.notes?.trim()) parts.push(`${T.notes}:\n${item.notes.trim()}`);
    if (parts.length) await Share.share({ message: parts.join("\n\n") });
  }
  async function handleShareAudio(entry: HistoryEntry) {
    if (entry.audioUri && await Sharing.isAvailableAsync()) {
      await Sharing.shareAsync(entry.audioUri);
    } else {
      Alert.alert(T.noAudioTitle, T.noAudioMessage);
    }
  }
  function deleteEntry(id: string) {
    const entry = history.find(e => e.id === id);
    Alert.alert(T.deleteTitle, T.deleteConfirm, [
      { text: T.cancel, style: "cancel" },
      { text: T.deleteAction, style: "destructive", onPress: async () => {
        if (entry?.audioUri) FileSystem.deleteAsync(entry.audioUri, { idempotent: true }).catch(() => {});
        await saveHistory(history.filter(e => e.id !== id));
        if (openMenuId === id) setOpenMenuId(null);
      }},
    ]);
  }
  function startRename(entry: HistoryEntry) {
    setEditingId(entry.id);
    setEditingTitle(entry.title);
    setOpenMenuId(null);
  }
  function speakerName(entry: HistoryEntry, speaker: string): string {
    return entry.speakerNames?.[speaker] || formatSpeaker(speaker);
  }
  function startSpeakerRename(entry: HistoryEntry, speaker: string) {
    setExpandedId(entry.id);
    setEditingSpeaker({ entryId: entry.id, speaker });
    setSpeakerDraft(speakerName(entry, speaker));
  }
  async function saveSpeakerName(entry: HistoryEntry) {
    if (!editingSpeaker || editingSpeaker.entryId !== entry.id) return;
    const speaker = editingSpeaker.speaker;
    const name = speakerDraft.trim();
    const names = { ...(entry.speakerNames || {}) };
    if (name && name !== formatSpeaker(speaker)) names[speaker] = name;
    else delete names[speaker];
    await saveHistory(history.map(e => e.id === entry.id ? { ...e, speakerNames: names } : e));
    setEditingSpeaker(null);
    setSpeakerDraft("");
  }
  async function toggleTask(entry: HistoryEntry, task: string) {
    const done = entry.doneTasks || [];
    const doneTasks = done.includes(task) ? done.filter((t) => t !== task) : [...done, task];
    await saveHistory(history.map(e => e.id === entry.id ? { ...e, doneTasks } : e));
  }
  async function toggleEntry(entry: HistoryEntry, isExpanded: boolean) {
    if (editingSpeaker?.entryId === entry.id) await saveSpeakerName(entry);
    setExpandedId(isExpanded ? null : entry.id);
  }
  async function saveRename() {
    if (!editingId || !editingTitle.trim()) { setEditingId(null); return; }
    await saveHistory(history.map(e => e.id === editingId ? { ...e, title: editingTitle.trim() } : e));
    setEditingId(null);
  }

  function formatTime(seconds: number): string {
    const m = Math.floor(seconds / 60);
    return `${m}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
  }
  function speakerIndex(speaker: string): number {
    const match = speaker.match(/\d+$/);
    return match ? parseInt(match[0], 10) : 0;
  }
  function formatSpeaker(speaker: string): string {
    const idx = speakerIndex(speaker);
    return `${T.speaker} ${idx + 1}`;
  }
  // Rebuild a readable transcript grouped by speaker (keeps diarization structure for share/export).
  function formatBySpeaker(segments?: Segment[], speakerNames?: Record<string, string>): string {
    if (!segments?.length) return "";
    let out = "";
    let lastSpeaker = "";
    for (const seg of segments) {
      const label = speakerNames?.[seg.speaker] || formatSpeaker(seg.speaker);
      const labelWithColon = label.endsWith(":") ? label : `${label}:`;
      if (label !== lastSpeaker) {
        if (out) out += "\n\n";
        out += labelWithColon;
        lastSpeaker = label;
      }
      out += ` ${seg.text}`;
    }
    return out.trim();
  }

  const hbColors = {
    text: theme.colors.onSurface,
    dim: theme.colors.onSurfaceVariant,
    card: theme.colors.surface,
    border: theme.colors.outline,
  };

  const themeToggleFooter = onToggleTheme ? (
    <View style={{ flexDirection: "column", gap: 10 }}>
      <Pressable
        onPress={onToggleTheme}
        accessibilityLabel={T.toggleDarkMode}
        hitSlop={8}
        style={{ alignSelf: "center", padding: 6 }}
      >
        <Text style={{ fontSize: 26, color: hbColors.text }}>◐</Text>
      </Pressable>
      <UsageMeter colors={hbColors} />
    </View>
  ) : undefined;

  const showNotebook = !!result && (isLive || isSaving);
  const pageColor = showNotebook ? paperColor(isDark) : theme.colors.background;

  return (
    <View style={{ flex: 1, backgroundColor: pageColor }}>
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0, left: 0, right: 0,
          height: Math.max(insets.top, 24),
          backgroundColor: pageColor,
          zIndex: 50,
        }}
      />
      <FloatingHamburger
        topOffset={topPad}
        colors={hbColors}
        footer={themeToggleFooter}
        menuItems={[
          { label: T.goPro, onPress: () => navigation?.navigate("Subscription") },
          { label: T.permissions, onPress: () => navigation?.navigate("Permissions") },
          { label: T.languageLabel, onPress: () => navigation?.navigate("Language") },
          { label: T.menuSupport, onPress: () => Linking.openURL("https://freesurf.tools/support") },
          { label: T.menuPrivacy, onPress: () => Linking.openURL("https://freesurf.tools/privacy") },
          { label: T.menuTerms, onPress: () => Linking.openURL("https://freesurf.tools/terms") },
        ]}
      />

      {showNotebook ? (
        <View style={{ flex: 1, paddingTop: topPad, paddingBottom: bottomPad + 52 }}>
          <View style={{ height: 48, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 }}>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: isLive ? theme.colors.error : theme.colors.outline }} />
            <Text variant="labelLarge" style={{ color: isLive ? theme.colors.error : theme.colors.onSurfaceVariant, fontWeight: "700", letterSpacing: 0.8, fontVariant: ["tabular-nums"] }}>
              {isLive ? `${T.live} ${formatTime(liveElapsed)}` : formatTime(liveElapsed)}
            </Text>
          </View>
          <LiveNotebook
            segments={result.segments || []}
            notes={notes}
            isDark={isDark}
            nameOf={formatSpeaker}
            penOf={speakerIndex}
            transcriptLabel={T.transcript}
            notesLabel={T.notes}
            listeningText={T.liveListening}
            notesHint={notesBusy ? T.notesUpdating : T.notesEmpty}
          />
        </View>
      ) : (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingTop: topPad + 48, paddingBottom: bottomPad + 86 }} keyboardShouldPersistTaps="handled">
        {result ? (
          <>
            <Card mode="contained">
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingLeft: 16, paddingRight: 4, paddingTop: 8, paddingBottom: 4 }}>
                <Text variant="labelMedium" style={{ color: theme.colors.onSurfaceVariant }}>{T.untitled}</Text>
                <View style={{ width: 36 }} />
              </View>
                {result.segments && result.segments.length > 0 ? (
                result.segments.map((seg: Segment, i: number) => {
                  const prev = i > 0 ? result.segments![i - 1] : null;
                  const showSpeaker = !prev || prev.speaker !== seg.speaker;
                  const color = SPEAKER_COLORS[speakerIndex(seg.speaker) % SPEAKER_COLORS.length];
                  return (
                    <View key={i} style={{ marginBottom: 12, paddingHorizontal: 16 }}>
                      {showSpeaker && (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 3 }}>
                          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
                          <Text variant="labelSmall" style={{ fontWeight: "700", color, letterSpacing: 0.5 }}>{formatSpeaker(seg.speaker)}</Text>
                          <Text variant="labelSmall" style={{ color: theme.colors.onSurfaceVariant }}>{formatTime(seg.start)}</Text>
                        </View>
                      )}
                      <Text variant="bodyLarge" style={{ fontSize: 18, lineHeight: 28 }}>{seg.text}</Text>
                    </View>
                  );
                })
              ) : (
                <Text variant="bodyLarge" style={{ lineHeight: 24, paddingHorizontal: 16 }}>{result.text || T.noText}</Text>
              )}
              {resultMenuOpen && (
                <View style={{ borderTopWidth: 0.5, borderTopColor: theme.colors.outline, flexDirection: "row", justifyContent: "space-around", paddingVertical: 4 }}>
                  <IconButton icon={() => <Share2 size={18} color={theme.colors.onSurface} />} onPress={() => { setResultMenuOpen(false); handleShare(result); }} />
                  <IconButton icon={() => <Trash2 size={18} color={theme.colors.error} />} onPress={() => { setResultMenuOpen(false); setResult(null); }} />
                </View>
              )}
              <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingRight: 4, paddingBottom: 4 }}>
                <IconButton icon={() => <EllipsisVertical size={18} color={theme.colors.onSurface} />} onPress={() => setResultMenuOpen(!resultMenuOpen)} />
              </View>
            </Card>
          </>
        ) : history.length > 0 ? (
          <>
            {history.map((entry) => {
              const isEditing = editingId === entry.id;
              const isExpanded = expandedId === entry.id;
              return (
                <View
                  key={entry.id}
                  style={[
                    { marginBottom: 12, backgroundColor: book.colors.paper, borderColor: book.colors.edge, overflow: "hidden" },
                    isExpanded ? { marginHorizontal: -16, borderTopWidth: 1, borderBottomWidth: 1 } : { borderWidth: 1, borderRadius: 6 },
                  ]}
                >
                  <Sheet colors={book.colors}>
                    <View style={{ flexDirection: "row", paddingLeft: book.margin, paddingRight: 6 }}>
                      <View style={{ flex: 1 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", height: book.row }}>
                          {isEditing ? (
                            <TextInput
                              style={{ flex: 1, height: book.row, padding: 0, fontFamily: book.font, fontSize: 25, color: book.pens[0], includeFontPadding: false }}
                              value={editingTitle} onChangeText={setEditingTitle}
                              onSubmitEditing={saveRename} onBlur={saveRename} autoFocus selectTextOnFocus
                            />
                          ) : (
                            <Pressable style={{ flexShrink: 1 }} onPress={() => void toggleEntry(entry, isExpanded)}>
                              <Handwriting font={book.font} color={book.colors.ink} size={25} numberOfLines={1}>{entry.title}</Handwriting>
                            </Pressable>
                          )}
                          {isExpanded && !isEditing && (
                            <Pressable onPress={() => startRename(entry)} hitSlop={8} style={{ paddingHorizontal: 8 }}>
                              <Pencil size={15} color={book.colors.faint} />
                            </Pressable>
                          )}
                        </View>
                        <Pressable onPress={() => void toggleEntry(entry, isExpanded)}>
                          <Handwriting font={book.font} color={book.colors.faint} size={17} numberOfLines={1}>
                            {new Date(entry.date).toLocaleDateString()} · {new Date(entry.date).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                          </Handwriting>
                        </Pressable>
                      </View>
                      {entry.audioUri && (
                        <IconButton
                          accessibilityLabel={playingAudioId === entry.id && isPlayingAudio ? "Pause" : "Play"}
                          icon={() => playingAudioId === entry.id && isPlayingAudio ? <Pause size={20} color={book.pens[0]} /> : <Play size={20} color={book.pens[0]} />}
                          size={24} onPress={() => playAudio(entry)} style={{ margin: 0, height: book.row * 2 }}
                        />
                      )}
                    </View>
                    {isExpanded && !!entry.segments?.length && (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 18, paddingLeft: book.margin, paddingRight: 10 }}>
                        <Handwriting font={book.font} color={book.colors.faint} size={19}>{T.speakers}</Handwriting>
                        {Array.from(new Set(entry.segments.map((seg: Segment) => seg.speaker))).map((speaker: string) => {
                          const pen = book.pens[speakerIndex(speaker) % book.pens.length];
                          if (editingSpeaker?.entryId === entry.id && editingSpeaker.speaker === speaker) {
                            return (
                              <TextInput
                                key={speaker}
                                style={{ minWidth: 130, height: book.row, padding: 0, fontFamily: book.font, fontSize: 20, color: pen, includeFontPadding: false }}
                                value={speakerDraft}
                                onChangeText={setSpeakerDraft}
                                onSubmitEditing={() => saveSpeakerName(entry)}
                                onBlur={() => saveSpeakerName(entry)}
                                autoFocus
                                selectTextOnFocus
                              />
                            );
                          }
                          return (
                            <Pressable key={speaker} onPress={() => startSpeakerRename(entry, speaker)} style={{ flexDirection: "row", alignItems: "center", gap: 6, height: book.row }}>
                              <Handwriting font={book.font} color={pen} size={20}>{speakerName(entry, speaker)}</Handwriting>
                              <Pencil size={13} color={book.colors.faint} />
                            </Pressable>
                          );
                        })}
                      </View>
                    )}
                  </Sheet>

                  {renderScrub(entry)}
                  {isExpanded && <View style={{ height: 2, backgroundColor: book.colors.divide }} />}

                  {entry.segments && entry.segments.length > 0 ? (
                    isExpanded ? (
                      <SavedNotebook segments={entry.segments} notes={entry.notes || ""} isDark={isDark} nameOf={(speaker) => speakerName(entry, speaker)} penOf={speakerIndex} transcriptLabel={T.transcript} notesLabel={T.notes} doneTasks={entry.doneTasks} onToggleTask={(task) => void toggleTask(entry, task)} />
                    ) : (
                      <TouchableOpacity activeOpacity={0.7} onPress={() => void toggleEntry(entry, isExpanded)}>
                        <SavedNotebook
                          segments={entry.segments.slice(0, 2).map((seg) => ({ ...seg, text: seg.text.length > 60 ? `${seg.text.slice(0, 60).trimEnd()}...` : seg.text }))}
                          notes=""
                          isDark={isDark}
                          nameOf={(speaker) => speakerName(entry, speaker)}
                          penOf={speakerIndex}
                        />
                      </TouchableOpacity>
                    )
                  ) : (
                    <TouchableOpacity activeOpacity={0.7} onPress={() => void toggleEntry(entry, isExpanded)}>
                      <Sheet colors={book.colors}>
                        <View style={{ paddingLeft: book.margin, paddingRight: 10 }}>
                          <Handwriting font={book.font} color={book.colors.ink}>
                            {isExpanded ? entry.text : entry.text.slice(0, 120) + (entry.text.length > 120 ? "..." : "")}
                          </Handwriting>
                          {isExpanded && !!entry.notes && <Handwriting font={book.font} color={book.colors.ink}>{`${T.notes}\n${entry.notes}`}</Handwriting>}
                        </View>
                      </Sheet>
                    </TouchableOpacity>
                  )}

                  <View style={{ borderTopWidth: 1, borderTopColor: book.colors.rule, flexDirection: "row", justifyContent: "space-around", paddingVertical: 4 }}>
                    <IconButton icon={() => <Share2 size={18} color={book.colors.ink} />} onPress={() => handleShare(entry)} />
                    {entry.audioUri && (
                      <IconButton icon={() => <AudioLines size={18} color={book.colors.ink} />} onPress={() => handleShareAudio(entry)} />
                    )}
                    <IconButton icon={() => <Pencil size={18} color={book.colors.ink} />} onPress={() => startRename(entry)} />
                    <IconButton icon={() => <Trash2 size={18} color={book.pens[1]} />} onPress={() => deleteEntry(entry.id)} />
                  </View>
                </View>
              );
            })}
          </>
        ) : (
          <Text variant="bodyLarge" style={{ color: theme.colors.onSurfaceVariant, textAlign: "center", paddingVertical: 80 }}>
            {T.emptyState}
          </Text>
        )}
      </ScrollView>
      )}

      <Modal visible={showAiExplainer} transparent animationType="fade" onRequestClose={() => setShowAiExplainer(false)}>
        <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.55)", justifyContent: "center", padding: 24 }}>
          <Surface style={{ borderRadius: 18, padding: 22, backgroundColor: theme.colors.surface }}>
            <Text variant="titleLarge" style={{ fontWeight: "800", marginBottom: 10 }}>{T.aiOffTitle}</Text>
            <Text variant="bodyMedium" style={{ color: theme.colors.onSurfaceVariant, lineHeight: 22, marginBottom: 8 }}>
              {T.aiOffBody1}
            </Text>
            <Text variant="bodyMedium" style={{ color: theme.colors.onSurfaceVariant, lineHeight: 22, marginBottom: 18 }}>
              {T.aiOffBody2}
            </Text>
            <Button
              mode="contained"
              onPress={() => { setShowAiExplainer(false); onReviewAiConsent(); }}
            >
              {T.reviewAiConsent}
            </Button>
            <Button mode="text" onPress={() => setShowAiExplainer(false)} style={{ marginTop: 6 }}>
              {T.cancel}
            </Button>
          </Surface>
        </View>
      </Modal>

      <Surface style={{ position: "absolute", bottom: 0, left: 0, right: 0, flexDirection: "row", padding: 12, paddingBottom: bottomPad, gap: 8, elevation: 2 }}>
        {isLive ? (
          <Button
            mode="contained"
            style={{ flex: 1 }}
            buttonColor={theme.colors.error}
            onPress={stopLiveRecording}
            icon={() => <Square size={16} color="#fff" />}
          >
            {T.stop}
          </Button>
        ) : isProcessing ? (
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.surfaceVariant, borderRadius: 100, gap: 8 }}>
            <ActivityIndicator size="small" color={theme.colors.primary} />
            <Text variant="labelMedium" style={{ color: theme.colors.onSurfaceVariant }}>{isSaving ? T.saving : T.transcribing}</Text>
          </View>
        ) : (
          <Button mode="contained" style={{ flex: 1 }} onPress={startLiveRecording} icon={() => <Radio size={16} color="#fff" />}>
            {T.record}
          </Button>
        )}
      </Surface>
    </View>
  );
}