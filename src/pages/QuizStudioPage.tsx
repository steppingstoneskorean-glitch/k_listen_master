// src/pages/QuizStudioPage.tsx
// ─────────────────────────────────────────────────────────────────────────────
// 🎛️ 운영자 퀴즈 스튜디오 — 모드별(B/I/A) 게임 제작 + AI 초안 생성 → 검수 → 배포
//
//   모드:
//     · B (Beginner · 어순 맞히기)   : 절 단위 블록의 정답 순서 (blocks[])
//     · I (Intermediate · 빈칸 받아쓰기) : A 와 같은 스키마, 더 짧고 쉬운 문장
//         (2026-11 이전 문항은 상황 이해 4지선다 — 그대로 두고 기존 편집 폼으로 수정 가능)
//     · A (Advanced · 빈칸 받아쓰기) : 전체 문장 + 빈칸 절 (기존) — AI 초안 생성 지원
//
//   흐름:
//     1) 유튜브 URL 입력 → 기존 초안/배포본(전 모드) 로드
//     2) 모드 탭 선택 → 해당 모드 문항 편집 (A 는 자막 붙여넣어 AI 생성 가능)
//     3) "초안 저장"(draft) / "배포"(published) — 모드 단위 병합이라 다른 모드 보존
//
//   접근 제한: ADMIN_EMAIL 로그인 시에만 렌더링
// ─────────────────────────────────────────────────────────────────────────────

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useAuth } from '@/lib/auth'
import {
  loadDraft,
  loadPublishedQuizzes,
  loadQuizCardInfo,
  quizCardTitle,
  saveQuizTitle,
  approveTitleSuggestion,
  saveModeItems,
  unpublishModeItems,
  itemMode,
  isChoiceItem,
  type QuizCardInfo,
  type QuizItem,
} from '@/lib/quizStore'
import type { GameMode } from '@/data/kArtistLive'
import ClauseChunker, { splitWords } from '@/components/admin/ClauseChunker'

const ADMIN_EMAIL = 'steppingstoneskorean@gmail.com'

// youtu.be / watch?v= / embed / 맨 ID 모두 지원
function extractVideoId(url: string): string {
  if (!url) return ''
  const patterns = [/(?:youtu\.be\/)([\w-]{11})/, /(?:v=)([\w-]{11})/, /(?:embed\/)([\w-]{11})/]
  for (const re of patterns) {
    const m = url.match(re)
    if (m) return m[1]
  }
  return /^[\w-]{11}$/.test(url.trim()) ? url.trim() : ''
}

const field =
  'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-400'

// 동적 Tailwind 클래스는 purge 되므로 모드별 정적 클래스 문자열을 미리 지정
const MODES: {
  key: GameMode
  label: string
  sub: string
  tabActive: string
  chipActive: string
}[] = [
  {
    key: 'B',
    label: 'Beginner',
    sub: '어순 맞히기',
    tabActive: 'border-emerald-400 bg-emerald-50',
    chipActive: 'border-emerald-300 bg-emerald-100 text-emerald-700',
  },
  {
    key: 'I',
    label: 'Intermediate',
    sub: '빈칸 받아쓰기 (쉬움)',
    tabActive: 'border-blue-400 bg-blue-50',
    chipActive: 'border-blue-300 bg-blue-100 text-blue-700',
  },
  {
    key: 'A',
    label: 'Advanced',
    sub: '빈칸 받아쓰기',
    tabActive: 'border-purple-400 bg-purple-50',
    chipActive: 'border-purple-300 bg-purple-100 text-purple-700',
  },
]

// 새 빈 문항 (모드별 기본 필드)
function emptyItem(videoId: string, mode: GameMode, seq: number): QuizItem {
  const base: QuizItem = {
    id: `${videoId.slice(0, 6).toLowerCase()}_${mode.toLowerCase()}${String(seq).padStart(2, '0')}`,
    videoId,
    mode,
    startTime: 0,
    endTime: 4,
    fullSentence: '',
    explanation: '',
    hasHardcodedSubs: true,
    initialSpeed: mode === 'A' ? 1.0 : 0.75,
  }
  if (mode === 'B') return { ...base, blocks: [] }
  // A·I 모두 빈칸 받아쓰기 (I 4지선다는 신규 생성하지 않는다)
  return { ...base, blankWord: '', hint: '' }
}

// 모드별 검증 — 문제 문자열 or null
// 해설이 다국어 JSON 문자열이면 파싱해 객체로 정규화한다.
//   · 스튜디오 편집 시 해설은 문자열로 저장되는데, '{…}' 형태(다국어 객체)를 그대로 두면
//     JSON 파싱 실패 시 원문이 그대로 노출된다. 저장 전에 파싱해 객체로 넣어 이를 방지한다.
//   · '{' 로 시작하면 JSON 으로 간주 — 유효하면 객체, 아니면 오류(ok:false).
//   · 일반 문자열(영어 원문 등)은 그대로 둔다.
function normalizeExplanation(
  exp: unknown,
): { ok: true; value: string | Record<string, string> } | { ok: false } {
  if (typeof exp !== 'string') return { ok: true, value: exp as Record<string, string> }
  const s = exp.trim()
  if (!s.startsWith('{')) return { ok: true, value: exp }
  try {
    const parsed = JSON.parse(s)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, value: parsed as Record<string, string> }
    }
    return { ok: false }
  } catch {
    return { ok: false }
  }
}

// 빈칸 길이 규칙 비교용 키 — 불러온 시점과 같으면(기존 문항) 규칙을 소급 적용하지 않는다
const blankKey = (q: QuizItem) => `${q.id}|${q.fullSentence}|${q.blankWord ?? ''}`
// 공백·문장부호를 뺀 글자 — '안녕하세요.' 에 [안녕하세요] 처럼 사실상 문장 전체인 빈칸을 잡는다
const bare = (s: string) => s.replace(/[\s.,!?~…'"“”‘’·]/g, '')
const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length

function itemProblem(q: QuizItem, i: number, legacy: Set<string>): string | null {
  const tag = `#${i + 1}`
  if (q.endTime <= q.startTime) return `${tag}: 종료 시간이 시작 시간보다 빨라요`
  if (!normalizeExplanation(q.explanation).ok)
    return `${tag}: 해설 JSON 형식 오류 — 닫는 따옴표/쉼표/줄바꿈(\\n) 확인 (다국어는 한 줄 JSON으로)`
  const m = itemMode(q)
  if (m === 'B') {
    if (!q.blocks || q.blocks.length < 2) return `${tag}(B): 블록이 2개 이상 필요해요 (문장 입력 후 절 묶기)`
  } else if (isChoiceItem(q)) {
    if (!q.fullSentence.trim()) return `${tag}(I): 듣기 대상 문장이 비어 있어요`
    if (q.options!.length !== 4 || q.options!.some((o) => !o.trim()))
      return `${tag}(I): 의미 보기 4개를 모두 입력하세요`
  } else {
    if (!q.fullSentence.trim()) return `${tag}(${m}): 전체 문장이 비어 있어요`
    if (!q.blankWord || !q.blankWord.trim()) return `${tag}(${m}): 빈칸 단어가 비어 있어요`
    if (!q.fullSentence.includes(q.blankWord)) return `${tag}(${m}): 빈칸이 전체 문장에 없어요 (띄어쓰기 확인)`
    // 빈칸 길이 규칙 — 중급 1~2어절, 고급 2어절 이상. 기존(불러온 그대로의) 문항은 예외.
    if (!legacy.has(blankKey(q))) {
      if (bare(q.blankWord) === bare(q.fullSentence)) return `${tag}(${m}): 문장 전체를 빈칸으로 만들 수 없어요`
      const n = wordCount(q.blankWord)
      if (m === 'I' && n > 2) return `${tag}(I): 중급 빈칸은 1~2어절이어야 해요 (지금 ${n}어절)`
      if (m === 'A' && n < 2) return `${tag}(A): 고급 빈칸은 2어절 이상이어야 해요 (띄어쓰기 기준)`
    }
  }
  return null
}

export default function QuizStudioPage() {
  const { user } = useAuth()
  const isAdmin = Boolean(user && user.email === ADMIN_EMAIL)

  // ?v=<videoId> — AI 퀴즈 담당이 텔레그램으로 보낸 검수 링크로 바로 열기
  const [searchParams] = useSearchParams()
  const [videoUrl, setVideoUrl] = useState(() => searchParams.get('v') ?? '')
  const videoId = useMemo(() => extractVideoId(videoUrl), [videoUrl])

  const [transcript, setTranscript] = useState('')
  // 레벨별 AI 생성 개수 (0 = 해당 레벨 건너뜀)
  // 넉넉히 뽑아 놓고 마음에 드는 문항만 남기도록 레벨당 20개가 기본 (필요 없는 레벨은 0)
  const [genCounts, setGenCounts] = useState<Record<GameMode, number>>({ B: 20, I: 20, A: 20 })

  const [items, setItems] = useState<QuizItem[]>([]) // 전 모드 문항
  // Step 3 일괄 선택 — items 의 인덱스. 문항이 지워지거나 통째로 바뀌면 인덱스가 밀리므로 그때마다 비운다
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [activeMode, setActiveMode] = useState<GameMode>('A')
  // 영상 기본 재생 속도 — B·I 문항에 일괄 적용 (A 는 항상 원속도 1.0)
  const [defaultSpeed, setDefaultSpeed] = useState(0.75)
  const [publishedCount, setPublishedCount] = useState<number | null>(null)
  // 불러온 시점의 빈칸 문항 키 — 빈칸 길이 규칙 도입 전 문항은 그대로 저장/배포할 수 있게 한다
  const [legacyBlanks, setLegacyBlanks] = useState<Set<string>>(new Set())
  // 불러온 시점에 있던 모드 — 한 모드의 문항을 전부 지우고 저장하면 그 모드도 문서에서 지워야 한다
  //   (남은 문항의 모드만 쓰면 지운 모드가 그대로 남아 다시 불러올 때 '복구'된다)
  const [loadedModes, setLoadedModes] = useState<GameMode[]>([])

  // 카드에 보일 퀴즈 제목 — 팟캐스트는 'Podcast_초급_제목' 으로 붙는다
  const [cardInfo, setCardInfo] = useState<QuizCardInfo | null>(null)
  const [titleInput, setTitleInput] = useState('')

  const [busy, setBusy] = useState<'' | 'generate' | 'save' | 'publish' | 'translate' | 'unpublish' | 'title'>('')
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [previewSrc, setPreviewSrc] = useState('')

  const say = (kind: 'ok' | 'err', text: string) => {
    setNotice({ kind, text })
    if (kind === 'ok') setTimeout(() => setNotice(null), 4000)
  }

  // videoId 확정 → 기존 초안/배포본(전 모드) 로드
  useEffect(() => {
    if (!videoId || !isAdmin) return
    let cancelled = false
    Promise.all([loadDraft(videoId), loadPublishedQuizzes(videoId)])
      .then(([draft, published]) => {
        if (cancelled) return
        // 초안이 있으면 초안, 없으면 배포본을 편집 시작점으로 사용 (다른 모드 유실 방지)
        const seed = draft && draft.length ? draft : published || []
        setItems(seed)
        setSelected(new Set())
        setLegacyBlanks(new Set([...seed, ...(published || [])].map(blankKey)))
        setLoadedModes([...new Set(seed.map(itemMode))])
        setPublishedCount(published ? published.length : 0)
        // 속도 select 를 기존 B·I 문항의 대표 속도(최빈값)와 동기화
        const nonA = seed.filter((q) => itemMode(q) !== 'A')
        if (nonA.length) {
          const freq: Record<string, number> = {}
          for (const q of nonA) {
            const s = String(q.initialSpeed ?? 0.75)
            freq[s] = (freq[s] || 0) + 1
          }
          const top = Object.entries(freq).sort((a, b) => b[1] - a[1])[0]
          if (top) setDefaultSpeed(Number(top[0]))
        }
      })
      .catch(() => {})
    loadQuizCardInfo(videoId)
      .then((info) => {
        if (cancelled) return
        setCardInfo(info)
        setTitleInput(info?.title ?? '')
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [videoId, isAdmin])

  const saveTitle = async () => {
    setBusy('title')
    try {
      await saveQuizTitle(videoId, titleInput)
      setCardInfo((prev) => (prev ? { ...prev, title: titleInput.trim(), titleI18n: {} } : prev))
      say('ok', '퀴즈 제목을 저장했습니다 — 홈/게임 카드에 바로 반영됩니다')
    } catch (err) {
      say('err', `제목 저장 실패: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy('')
    }
  }

  // 퀴즈 담당의 제목 제안 승인 → 4개 언어 제목 + 아티스트 태그 확정
  const approveSuggestion = async () => {
    const sug = cardInfo?.suggestion
    if (!sug) return
    setBusy('title')
    try {
      await approveTitleSuggestion(videoId, sug)
      setCardInfo((prev) =>
        prev ? { ...prev, title: sug.en, titleI18n: { ko: sug.ko, es: sug.es, ja: sug.ja }, artist: sug.artist, suggestion: null } : prev,
      )
      setTitleInput(sug.en)
      say('ok', '제안된 제목을 승인했습니다 — 홈/게임 카드에 바로 반영됩니다')
    } catch (err) {
      say('err', `승인 실패: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy('')
    }
  }

  // ── AI 초안 생성 (B/I/A 3레벨 파이프라인) ────────────────────────────────────
  const generate = useCallback(async () => {
    if (!user || !videoId) return
    setBusy('generate')
    setNotice(null)
    try {
      const idToken = await user.getIdToken()
      const r = await fetch('/api/generate-quiz', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ videoId, transcript, counts: genCounts }),
      })
      // 서버가 JSON 대신 Vercel 게이트웨이 오류 텍스트("An error occurred…")를 반환할 수 있다
      // (함수 시간 초과 등) — 그대로 JSON.parse 하면 "Unexpected token 'A'" 로 깨지므로
      // 먼저 text 로 읽고 방어적으로 파싱해 원인을 알 수 있는 메시지로 바꿔준다.
      const text = await r.text()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let data: any
      try {
        data = JSON.parse(text)
      } catch {
        throw new Error(
          r.status === 504 || /timeout|timed out|FUNCTION_INVOCATION/i.test(text)
            ? `서버 시간 초과 (${r.status}) — 레벨별 생성 개수를 줄여 다시 시도해 주세요`
            : `서버 오류 (${r.status}) — 잠시 후 다시 시도해 주세요`,
        )
      }
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      // 서버가 이미 mode 태그를 붙여 반환 — 생성된 모드만 교체, 나머지 모드는 보존
      // 재생 속도는 영상 설정의 기본 속도를 적용
      const newItems: QuizItem[] = (data.quizzes as QuizItem[]).map((q) => ({
        ...q,
        mode: itemMode(q),
        initialSpeed: itemMode(q) === 'A' ? 1.0 : q.initialSpeed ?? defaultSpeed,
      }))
      const generatedModes = [...new Set(newItems.map(itemMode))]
      setItems((prev) => [...prev.filter((q) => !generatedModes.includes(itemMode(q))), ...newItems])
      setSelected(new Set())
      setActiveMode(generatedModes[0] ?? 'A')
      const g = data.generated || {}
      // 레벨별로 따로 생성하므로 일부 레벨만 실패할 수 있다 — 실패한 레벨은 기존 문항이 그대로 남는다
      const failed = Object.entries((data.failed || {}) as Record<string, string>)
      const done = `AI 초안 생성 완료 — B ${g.B ?? 0}개 · I ${g.I ?? 0}개 · A ${g.A ?? 0}개. 마음에 드는 문항만 남기고 저장/배포하세요.`
      if (failed.length) say('err', `${done} 단, ${failed.map(([lv, msg]) => `${lv} 실패(${msg})`).join(' · ')}`)
      else say('ok', done)
    } catch (e) {
      say('err', e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }, [user, videoId, transcript, genCounts, defaultSpeed])

  // ── 문항 편집 헬퍼 (flat index 기준) ─────────────────────────────────────────
  const update = (i: number, patch: Partial<QuizItem>) =>
    setItems((prev) => prev.map((q, j) => (j === i ? { ...q, ...patch } : q)))
  const remove = (i: number) => {
    setItems((prev) => prev.filter((_, j) => j !== i))
    setSelected(new Set())
  }
  const addItem = () =>
    setItems((prev) => {
      const seq = prev.filter((q) => itemMode(q) === activeMode).length + 1
      const item = emptyItem(videoId, activeMode, seq)
      return [...prev, activeMode === 'A' ? item : { ...item, initialSpeed: defaultSpeed }]
    })

  const previewSegment = (q: QuizItem) => {
    setPreviewSrc(
      `https://www.youtube.com/embed/${q.videoId}?start=${Math.floor(q.startTime)}&end=${Math.ceil(
        q.endTime,
      )}&autoplay=1&rel=0`,
    )
  }

  // 전체 검증 + 현재 모드 문항(원본 인덱스 유지)
  const problems = useMemo(
    () => items.map((q, i) => itemProblem(q, i, legacyBlanks)).filter(Boolean) as string[],
    [items, legacyBlanks],
  )
  const shown = useMemo(
    () => items.map((q, i) => ({ q, i })).filter(({ q }) => itemMode(q) === activeMode),
    [items, activeMode],
  )
  const modeCounts = useMemo(() => {
    const c: Record<GameMode, number> = { B: 0, I: 0, A: 0 }
    for (const q of items) c[itemMode(q)]++
    return c
  }, [items])

  // ── 일괄 선택/삭제 (현재 모드 문항만 대상) ─────────────────────────────────
  //   AI 가 레벨당 20개씩 만들어 두면, 마음에 안 드는 것을 한 번에 지우거나 고른 것만 남긴다
  const shownSelected = shown.filter(({ i }) => selected.has(i))
  const allShownSelected = shown.length > 0 && shownSelected.length === shown.length
  const toggleSelect = (i: number) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(i)) next.delete(i)
      else next.add(i)
      return next
    })
  const toggleSelectAll = () => setSelected(allShownSelected ? new Set() : new Set(shown.map(({ i }) => i)))
  const removeIndices = (drop: number[], question: string) => {
    if (!drop.length || !window.confirm(question)) return
    const set = new Set(drop)
    setItems((prev) => prev.filter((_, j) => !set.has(j)))
    setSelected(new Set())
  }
  const deleteSelected = () =>
    removeIndices(
      shownSelected.map(({ i }) => i),
      `선택한 ${shownSelected.length}개 문항을 지울까요? (저장 전까지는 학습자에게 영향 없음)`,
    )
  const keepSelectedOnly = () => {
    const drop = shown.filter(({ i }) => !selected.has(i)).map(({ i }) => i)
    removeIndices(drop, `선택하지 않은 ${drop.length}개를 지우고 ${shownSelected.length}개만 남길까요?`)
  }

  // ── 배포 직후 해설 ja/es 번역 (api/translate-explanations, 이 영상만) ──────────
  //   서버가 60초 상한 때문에 끊어서 처리하면(budgetHit) 몇 번 이어서 호출한다.
  //   번역 결과는 Firestore 에 저장되므로, 끝나면 초안을 다시 불러와 편집 상태에 반영
  //   (안 그러면 다음 저장 때 en 원문만 있는 상태로 덮어써 번역이 지워진다).
  const translateExplanations = useCallback(async (): Promise<string> => {
    if (!user || !videoId) return ''
    const idToken = await user.getIdToken()
    let filled = 0
    let failed = 0
    let remaining = 0
    for (let round = 0; round < 4; round++) {
      const r = await fetch('/api/translate-explanations', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ videoId }),
      })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data: any = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      filled += data.filled || 0
      failed = data.failed || 0
      remaining = data.remaining || 0
      // 다 끝났거나, 시간 초과가 아닌데 남은 것(가드 탈락 등)은 재시도해도 같은 결과
      if (!remaining || !data.budgetHit) break
    }
    const draft = await loadDraft(videoId)
    if (draft && draft.length) {
      setItems(draft)
      setSelected(new Set())
    }
    if (!filled && !remaining) return ''
    return remaining
      ? ` · 해설 번역 ${filled}개 완료, ${remaining}개 남음(다음 배포 때 재시도)`
      : ` · 해설 ja/es 번역 ${filled}개 완료${failed ? ` (실패 ${failed})` : ''}`
  }, [user, videoId])

  // ── 저장 / 배포 / 배포취소 (모드 단위 병합) ─────────────────────────────────
  const persist = useCallback(
    async (mode: 'save' | 'publish' | 'unpublish') => {
      if (!videoId) return
      if (mode !== 'unpublish' && problems.length) {
        say('err', '수정이 필요합니다: ' + problems[0])
        return
      }
      const presentModes = [...new Set(items.map(itemMode))] as GameMode[]
      // 문서에 쓸 모드 = 지금 남은 모드 + 불러올 때 있던 모드 (전부 지운 모드도 비워서 저장)
      const writeModes = [...new Set([...presentModes, ...loadedModes])] as GameMode[]
      setBusy(mode)
      try {
        if (mode === 'unpublish') {
          await unpublishModeItems(videoId, writeModes)
          setPublishedCount(0)
          say('ok', '배포가 취소되었습니다.')
        } else {
          // 저장 전에 해설 JSON 문자열을 객체로 정규화(파싱) — 언어별 표시 안정화
          const normalizedItems = items.map((q) => {
            const r = normalizeExplanation(q.explanation)
            return r.ok ? { ...q, explanation: r.value } : q
          })
          await saveModeItems(videoId, writeModes, normalizedItems, mode === 'publish')
          setLoadedModes(presentModes)
          if (mode === 'publish') {
            setPublishedCount(items.length)
            const done = `🎉 배포 완료! /kpop-quiz/${videoId} 에서 ${presentModes.join('/')} 모드가 보입니다.`
            // 배포 자체는 끝났으므로 번역 실패는 배포 실패로 취급하지 않는다
            setBusy('translate')
            setNotice({ kind: 'ok', text: done + ' 해설 일본어·스페인어 번역 중…' })
            try {
              say('ok', done + (await translateExplanations()))
            } catch (e) {
              say('err', `${done} 단, 해설 번역 실패: ${e instanceof Error ? e.message : String(e)}`)
            }
          } else {
            say('ok', '초안이 저장되었습니다 (학습자에게는 아직 비공개).')
          }
        }
      } catch (e) {
        say('err', e instanceof Error ? e.message : String(e))
      } finally {
        setBusy('')
      }
    },
    [videoId, items, loadedModes, problems, translateExplanations],
  )

  if (!isAdmin) {
    return (
      <div className="mx-auto max-w-md px-4 py-24 text-center">
        <p className="text-4xl">🔒</p>
        <h1 className="mt-3 text-lg font-extrabold text-slate-900">운영자 전용 페이지</h1>
        <p className="mt-2 text-sm text-slate-500">관리자 계정으로 로그인해 주세요.</p>
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-8 text-slate-800">
      <header className="mb-6">
        <h1 className="text-2xl font-black tracking-tight text-slate-900">🎛️ 퀴즈 스튜디오</h1>
        <p className="mt-1 text-sm text-slate-500">
          한 영상에 <b>어순(B)·쉬운 빈칸(I)·빈칸(A)</b> 세 가지 게임을 만들 수 있어요. 모드별로 만들고 함께 배포하세요.
        </p>
      </header>

      {/* ── STEP 1: 영상 ── */}
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-sm font-bold uppercase tracking-wide text-indigo-500">Step 1 · 영상</h2>
        <label className="mt-3 block text-xs font-semibold text-slate-500">
          유튜브 URL 또는 영상 ID
          <input
            className={`mt-1 ${field}`}
            value={videoUrl}
            onChange={(e) => setVideoUrl(e.target.value)}
            placeholder="https://www.youtube.com/watch?v=..."
          />
          {videoUrl && !videoId && (
            <span className="mt-1 block text-xs font-medium text-amber-600">⚠️ 유효한 영상 ID를 찾지 못했습니다</span>
          )}
          {videoId && (
            <span className="mt-1 block text-xs font-medium text-emerald-600">
              ✔ videoId: {videoId}
              {publishedCount !== null &&
                (publishedCount > 0 ? ` · 현재 ${publishedCount}개 배포 중` : ' · 미배포')}
            </span>
          )}
        </label>
        {videoId && (
          <div className="mt-4">
            <label className="block text-xs font-semibold text-slate-500" htmlFor="quiz-title">
              퀴즈 제목 (홈/게임 카드에 표시)
            </label>
            <div className="mt-1 flex gap-2">
              <input
                id="quiz-title"
                className={field}
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
                placeholder="예: 한국 카페, 왜 오래 있어요?"
              />
              <button
                onClick={saveTitle}
                disabled={busy !== '' || titleInput.trim() === (cardInfo?.title ?? '')}
                className="shrink-0 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {busy === 'title' ? '저장 중…' : '제목 저장'}
              </button>
            </div>
            {cardInfo && (
              <span className="mt-1 block text-[11px] font-medium text-slate-400">
                카드 제목 미리보기: <b className="text-slate-600">{quizCardTitle({ ...cardInfo, title: titleInput.trim() })}</b>
                {cardInfo.isPodcast && ' · 팟캐스트는 Podcast_레벨_제목 형식으로 자동으로 붙어요'}
              </span>
            )}
            {cardInfo?.suggestion && !cardInfo.isPodcast && !cardInfo.title && (
              <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm">
                <p className="text-xs font-bold text-amber-700">🏷️ 퀴즈 담당의 제목 제안 — 승인해야 카드에 보여요</p>
                <p className="mt-1 text-[11px] text-amber-600">
                  원제: {cardInfo.suggestion.sourceTitle} ({cardInfo.suggestion.channel})
                </p>
                <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-slate-700">
                  {(['en', 'ko', 'es', 'ja'] as const).map((k) => (
                    <Fragment key={k}>
                      <dt className="text-xs font-bold uppercase text-slate-400">{k}</dt>
                      <dd>{cardInfo.suggestion?.[k]}</dd>
                    </Fragment>
                  ))}
                  <dt className="text-xs font-bold text-slate-400">태그</dt>
                  <dd>{cardInfo.suggestion.artist}</dd>
                </dl>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    onClick={approveSuggestion}
                    disabled={busy !== ''}
                    className="rounded-xl bg-amber-500 px-4 py-2 text-sm font-semibold text-white shadow hover:bg-amber-600 disabled:opacity-40"
                  >
                    ✔ 이 제목으로 승인
                  </button>
                  <button
                    onClick={() => setTitleInput(cardInfo.suggestion?.en ?? '')}
                    className="rounded-xl bg-white px-4 py-2 text-sm font-semibold text-amber-700 shadow hover:bg-amber-100"
                  >
                    ✎ 입력란으로 가져와 고치기
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 알림 */}
      {notice && (
        <p
          className={`mt-4 rounded-xl px-4 py-3 text-sm font-semibold ${
            notice.kind === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-600'
          }`}
        >
          {notice.text}
        </p>
      )}

      {videoId && (
        <>
          {/* ── 영상 설정: 기본 재생 속도 (B·I 만 — A 는 항상 원속도) ── */}
          <section className="mt-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="text-sm font-bold uppercase tracking-wide text-indigo-500">영상 설정 · 재생 속도</h2>
            <label className="mt-3 block max-w-sm text-xs font-semibold text-slate-500">
              B·I 기본 재생 속도 (B·I 문항에 즉시 적용 · 새 문항/AI 생성에도 사용)
              <select
                className={`mt-1 ${field}`}
                value={defaultSpeed}
                onChange={(e) => {
                  const v = Number(e.target.value)
                  setDefaultSpeed(v)
                  setItems((prev) => prev.map((q) => (itemMode(q) === 'A' ? q : { ...q, initialSpeed: v })))
                }}
              >
                {[0.5, 0.75, 1.0].map((rate) => (
                  <option key={rate} value={rate}>
                    {rate.toFixed(2)}배{rate === 0.75 ? ' (기본)' : ''}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-[11px] font-medium text-slate-400">
                고급(A)은 항상 원속도(1.0배)로 시작해요. 학습자가 직접 낮출 수는 있어요.
              </span>
            </label>
          </section>

          {/* ── STEP 2: 모드 선택 탭 ── */}
          <section className="mt-6">
            <h2 className="text-sm font-bold uppercase tracking-wide text-indigo-500">Step 2 · 모드 선택</h2>
            <div className="mt-3 grid grid-cols-3 gap-2">
              {MODES.map((m) => {
                const active = activeMode === m.key
                return (
                  <button
                    key={m.key}
                    onClick={() => {
                      setActiveMode(m.key)
                      setSelected(new Set())
                    }}
                    className={`rounded-xl border-2 p-3 text-left transition-all ${
                      active ? m.tabActive : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-black ${
                          active ? m.chipActive : 'border-slate-200 bg-slate-100 text-slate-500'
                        }`}
                      >
                        {m.key}
                      </span>
                      <span className="text-sm font-extrabold text-slate-900">{m.label}</span>
                      <span className="ml-auto text-[11px] font-bold text-slate-400">{modeCounts[m.key]}</span>
                    </div>
                    <p className="mt-1 text-[11px] font-semibold text-slate-500">{m.sub}</p>
                  </button>
                )
              })}
            </div>
          </section>

          {/* ── AI 자동 생성 파이프라인 (B/I/A 3레벨 동시 생성) ── */}
          <section className="mt-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="text-sm font-bold text-slate-700">✨ AI 초안 생성 — STT 자막 → B/I/A 3레벨 자동 출제</h3>
            <p className="mt-1 text-[11px] text-slate-400">
              생성된 레벨의 기존 문항은 교체되고, 개수를 0으로 둔 레벨은 건드리지 않습니다.
            </p>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-4">
              <label className="text-xs font-semibold text-slate-500 sm:col-span-3">
                자막 (유튜브 → 더보기 → &ldquo;스크립트 표시&rdquo; → 전체 복사 · 타임스탬프 포함)
                <textarea
                  rows={6}
                  className={`mt-1 ${field} font-mono text-xs`}
                  value={transcript}
                  onChange={(e) => setTranscript(e.target.value)}
                  placeholder={'0:05\n안녕하세요 여러분\n0:08\n오늘은 같이 요리를 해볼 거예요\n...'}
                />
              </label>
              <div className="text-xs font-semibold text-slate-500">
                레벨별 생성 개수
                {([
                  ['B', '어순', [0, 5, 10, 15, 20, 25]],
                  ['I', '쉬운 빈칸', [0, 5, 10, 15, 20, 25]],
                  ['A', '빈칸', [0, 5, 10, 15, 20, 25]],
                ] as [GameMode, string, number[]][]).map(([m, label, opts]) => (
                  <label key={m} className="mt-1.5 flex items-center gap-2">
                    <span className="w-16 shrink-0">{m} · {label}</span>
                    <select
                      className={field}
                      value={genCounts[m]}
                      onChange={(e) => setGenCounts((prev) => ({ ...prev, [m]: Number(e.target.value) }))}
                    >
                      {opts.map((n) => (
                        <option key={n} value={n}>{n}개</option>
                      ))}
                    </select>
                  </label>
                ))}
                <button
                  onClick={generate}
                  disabled={
                    !videoId ||
                    transcript.trim().length < 50 ||
                    busy !== '' ||
                    genCounts.B + genCounts.I + genCounts.A === 0
                  }
                  className="mt-2 w-full rounded-xl bg-indigo-600 px-3 py-2 text-xs font-semibold text-white shadow hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {busy === 'generate' ? '⏳ AI가 레벨별로 퀴즈를 만드는 중… (보통 1분, 최대 4분)' : '✨ AI 생성'}
                </button>
              </div>
            </div>
          </section>

          {/* ── 구간 미리듣기 (스크롤해도 상단에 고정) ── */}
          {previewSrc && (
            <section className="sticky top-2 z-10 mt-4 overflow-hidden rounded-2xl bg-black shadow-lg">
              <div className="relative aspect-video w-full">
                <iframe
                  key={previewSrc}
                  src={previewSrc}
                  title="segment preview"
                  allow="autoplay; encrypted-media"
                  className="absolute inset-0 h-full w-full"
                />
              </div>
            </section>
          )}

          {/* ── STEP 3: 모드별 문항 편집 ── */}
          <section className="mt-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-bold uppercase tracking-wide text-indigo-500">
                Step 3 · {MODES.find((m) => m.key === activeMode)?.label} 문항 ({shown.length})
              </h2>
              {/* 난이도(별) 설정은 상단 "영상 설정" 카드로 이동 */}
              <button
                onClick={addItem}
                className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-200"
              >
                + 문항 추가
              </button>
            </div>

            {shown.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={allShownSelected}
                    onChange={toggleSelectAll}
                    className="h-4 w-4 rounded border-slate-300 accent-indigo-600"
                  />
                  전체 선택
                </label>
                <span className="text-slate-400">{shownSelected.length}개 선택됨</span>
                <button
                  onClick={deleteSelected}
                  disabled={shownSelected.length === 0}
                  className="ml-auto rounded-lg bg-red-50 px-3 py-1 text-red-500 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  🗑 선택 삭제
                </button>
                <button
                  onClick={keepSelectedOnly}
                  disabled={shownSelected.length === 0 || allShownSelected}
                  className="rounded-lg bg-indigo-50 px-3 py-1 text-indigo-600 hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  ✔ 선택한 것만 남기기
                </button>
              </div>
            )}

            {shown.length === 0 && (
              <p className="mt-3 rounded-xl bg-slate-50 p-4 text-xs text-slate-400">
                이 모드의 문항이 아직 없어요. &ldquo;+ 문항 추가&rdquo; 또는 AI 생성으로 시작하세요.
              </p>
            )}

            <ul className="mt-3 space-y-4">
              {shown.map(({ q, i }) => (
                <li
                  key={q.id || i}
                  className={`rounded-2xl border bg-white p-4 shadow-sm ${
                    selected.has(i) ? 'border-indigo-400 ring-2 ring-indigo-100' : 'border-slate-200'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <label className="flex cursor-pointer items-center gap-2 text-xs font-black text-slate-400">
                      <input
                        type="checkbox"
                        checked={selected.has(i)}
                        onChange={() => toggleSelect(i)}
                        className="h-4 w-4 rounded border-slate-300 accent-indigo-600"
                      />
                      <span className="font-mono">{q.id}</span>
                    </label>
                    <div className="flex gap-2">
                      <button
                        onClick={() => previewSegment(q)}
                        className="rounded-lg bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-100"
                      >
                        ▶ 구간 미리듣기
                      </button>
                      <button
                        onClick={() => remove(i)}
                        className="rounded-lg bg-red-50 px-3 py-1 text-xs font-semibold text-red-500 hover:bg-red-100"
                      >
                        삭제
                      </button>
                    </div>
                  </div>

                  {/* 공통: 구간/속도/자막 */}
                  <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
                    <label className="text-xs font-semibold text-slate-500">
                      시작 (초)
                      <input
                        type="number"
                        step="0.5"
                        className={`mt-1 ${field}`}
                        value={q.startTime}
                        onChange={(e) => update(i, { startTime: Number(e.target.value) })}
                      />
                    </label>
                    <label className="text-xs font-semibold text-slate-500">
                      종료 (초)
                      <input
                        type="number"
                        step="0.5"
                        className={`mt-1 ${field}`}
                        value={q.endTime}
                        onChange={(e) => update(i, { endTime: Number(e.target.value) })}
                      />
                    </label>
                    <label className="text-xs font-semibold text-slate-500">
                      재생 속도
                      {activeMode === 'A' ? (
                        <p className={`mt-1 ${field} bg-slate-50 text-slate-400`}>1.00배 (고정)</p>
                      ) : (
                        <select
                          className={`mt-1 ${field}`}
                          value={q.initialSpeed ?? 0.75}
                          onChange={(e) => update(i, { initialSpeed: Number(e.target.value) })}
                        >
                          {[0.5, 0.75, 1.0].map((rate) => (
                            <option key={rate} value={rate}>
                              {rate.toFixed(2)}배{rate === 0.75 ? ' (기본)' : ''}
                            </option>
                          ))}
                        </select>
                      )}
                    </label>
                    <label className="col-span-2 flex items-end gap-2 pb-2 text-xs font-semibold text-slate-500">
                      <input
                        type="checkbox"
                        checked={q.hasHardcodedSubs ?? true}
                        onChange={(e) => update(i, { hasHardcodedSubs: e.target.checked })}
                        className="h-4 w-4 rounded border-slate-300 accent-indigo-600"
                      />
                      영상에 박힌 자막 있음 (하단 블라인드)
                    </label>
                  </div>

                  {/* ── A·I: 빈칸 받아쓰기 ── */}
                  {activeMode !== 'B' && !isChoiceItem(q) && (
                    <>
                      <label className="mt-2 block text-xs font-semibold text-slate-500">
                        전체 문장 (한국어 원문)
                        <input
                          translate="no"
                          className={`mt-1 notranslate ${field}`}
                          value={q.fullSentence}
                          onChange={(e) => update(i, { fullSentence: e.target.value })}
                        />
                      </label>
                      <label className="mt-2 block text-xs font-semibold text-slate-500">
                        빈칸 ({activeMode === 'I' ? '중급: 1~2어절' : '고급: 2어절 이상'} · 전체 문장 안의 글자·띄어쓰기와 정확히 일치)
                        <input
                          translate="no"
                          className={`mt-1 notranslate ${field} ${
                            q.blankWord && !q.fullSentence.includes(q.blankWord) ? 'border-red-400 bg-red-50' : ''
                          }`}
                          value={q.blankWord ?? ''}
                          onChange={(e) => update(i, { blankWord: e.target.value })}
                        />
                      </label>
                      <label className="mt-2 block text-xs font-semibold text-slate-500">
                        힌트 (선택 · {activeMode === 'I' ? '정답 초성은 자동으로 보여줘요' : '학습자가 열면 정답이어도 🔺 감점'})
                        <textarea
                          rows={2}
                          className={`mt-1 ${field}`}
                          value={q.hint ?? ''}
                          onChange={(e) => update(i, { hint: e.target.value })}
                        />
                      </label>
                    </>
                  )}

                  {/* ── B: 어순 맞히기 (절 블록) ── */}
                  {activeMode === 'B' && (
                    <>
                      <label className="mt-2 block text-xs font-semibold text-slate-500">
                        전체 문장 (입력 후 아래에서 절 단위로 묶기 — 블록 순서 = 정답 순서)
                        <input
                          translate="no"
                          className={`mt-1 notranslate ${field}`}
                          value={q.fullSentence}
                          onChange={(e) =>
                            update(i, { fullSentence: e.target.value, blocks: splitWords(e.target.value) })
                          }
                          placeholder="예: 물 좀 갖다 주시겠어요?"
                        />
                      </label>
                      <div className="mt-2">
                        <ClauseChunker
                          chunks={q.blocks ?? []}
                          onChange={(next) => update(i, { blocks: next, fullSentence: next.join(' ') })}
                        />
                      </div>
                    </>
                  )}

                  {/* ── 레거시 I: 의미 이해하기 (4지선다 · 기존 배포분 편집용) ── */}
                  {isChoiceItem(q) && (
                    <>
                      <p className="mt-2 rounded-lg bg-slate-50 px-3 py-1.5 text-[11px] font-semibold text-slate-400">
                        기존 4지선다 문항 (그대로 유지) — 새 중급 문항은 빈칸 받아쓰기로 만들어져요
                      </p>
                      <label className="mt-2 block text-xs font-semibold text-slate-500">
                        듣기 대상 대화 블록 (한국어 원문 · 20~30초 분량)
                        <textarea
                          translate="no"
                          rows={2}
                          className={`mt-1 notranslate ${field}`}
                          value={q.fullSentence}
                          onChange={(e) => update(i, { fullSentence: e.target.value })}
                        />
                      </label>
                      <label className="mt-2 block text-xs font-semibold text-slate-500">
                        상황 이해 질문 (비우면 기본 안내문 사용)
                        <input
                          translate="no"
                          className={`mt-1 notranslate ${field}`}
                          value={q.question ?? ''}
                          onChange={(e) => update(i, { question: e.target.value })}
                          placeholder="다음 대화의 상황으로 가장 알맞은 것은?"
                        />
                      </label>
                      <p className="mt-2 text-xs font-semibold text-slate-500">보기 4개 (라디오로 정답 선택)</p>
                      {[0, 1, 2, 3].map((oi) => {
                        const opts = q.options ?? ['', '', '', '']
                        return (
                          <div key={oi} className="mt-1.5 flex items-center gap-2">
                            <input
                              type="radio"
                              name={`correct-${q.id}`}
                              checked={(q.correctIndex ?? 0) === oi}
                              onChange={() => update(i, { correctIndex: oi })}
                              className="h-4 w-4 accent-indigo-600"
                            />
                            <input
                              className={field}
                              value={opts[oi] ?? ''}
                              onChange={(e) =>
                                update(i, { options: opts.map((o, k) => (k === oi ? e.target.value : o)) })
                              }
                              placeholder={`보기 ${String.fromCharCode(65 + oi)}`}
                            />
                          </div>
                        )
                      })}
                    </>
                  )}

                  {/* 공통: 해설 */}
                  <label className="mt-2 block text-xs font-semibold text-slate-500">
                    해설 (비우면 해설창 숨김 · 줄바꿈 유지)
                    <textarea
                      rows={3}
                      className={`mt-1 ${field} whitespace-pre-wrap`}
                      value={typeof q.explanation === 'string' ? q.explanation : JSON.stringify(q.explanation ?? '')}
                      onChange={(e) => update(i, { explanation: e.target.value })}
                    />
                  </label>
                </li>
              ))}
            </ul>

            {/* ── STEP 4: 저장/배포 ── */}
            <div className="sticky bottom-4 mt-6 flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white/95 p-4 shadow-lg backdrop-blur">
              {problems.length > 0 && (
                <span className="w-full text-xs font-semibold text-amber-600">⚠️ {problems[0]}</span>
              )}
              <span className="w-full text-[11px] font-medium text-slate-400">
                저장/배포 시 B·I·A 전 모드가 함께 반영됩니다 (총 {items.length}문항)
              </span>
              <button
                onClick={() => persist('save')}
                disabled={busy !== '' || items.length === 0}
                className="rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white shadow hover:bg-slate-800 disabled:opacity-40"
              >
                {busy === 'save' ? '저장 중…' : '💾 초안 저장'}
              </button>
              <button
                onClick={() => persist('publish')}
                disabled={busy !== '' || problems.length > 0 || items.length === 0}
                className="rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white shadow hover:bg-emerald-700 disabled:opacity-40"
              >
                {busy === 'publish' ? '배포 중…' : busy === 'translate' ? '해설 번역 중…' :'🚀 배포 (학습자에게 공개)'}
              </button>
              {publishedCount !== null && publishedCount > 0 && (
                <button
                  onClick={() => persist('unpublish')}
                  disabled={busy !== ''}
                  className="rounded-xl bg-red-50 px-4 py-2.5 text-sm font-semibold text-red-500 hover:bg-red-100 disabled:opacity-40"
                >
                  배포 취소
                </button>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  )
}
