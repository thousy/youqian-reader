import { existsSync, appendFileSync, statSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from 'fs'
import { readFile as readFileAsync } from 'fs/promises'
import { join } from 'path'
import { getPortableDataDir } from '../portablePath.js'
import { getBookById, updateBook, getAllBooks, addBook } from '../database.js'
import { getNovelChapters, getChapterContent, searchNovels, getAllSourcesInfo, getEnabledSources } from './sourceManager.js'
import { buildEpub } from './epubBuilder.js'
import { toSimplified } from './utils.js'
import { applyReplaceRules } from './replaceRuleEngine.js'
import { parseBbsChapterInfo, filterOverlappingBbsChapters } from './ruleEngine.js'

// ⚡ 正文内存直通高速缓存池（容量 40 章，LRU 淘汰），翻页 0 磁盘 I/O 毫秒级瞬开
const recentChapterContentMemoryCache = new Map()
const MAX_MEMORY_CHAPTER_CACHE = 40

function setMemoryChapterCache(key, value) {
  if (recentChapterContentMemoryCache.has(key)) {
    recentChapterContentMemoryCache.delete(key)
  } else if (recentChapterContentMemoryCache.size >= MAX_MEMORY_CHAPTER_CACHE) {
    const oldestKey = recentChapterContentMemoryCache.keys().next().value
    if (oldestKey) recentChapterContentMemoryCache.delete(oldestKey)
  }
  recentChapterContentMemoryCache.set(key, value)
}

/**
 * 获取指定书籍的本地章节缓存目录 (data/novel_cache/<bookId>)
 */
export function getNovelCacheDir(bookId) {
  const dir = join(getPortableDataDir(), 'novel_cache', String(bookId).replace(/[^a-zA-Z0-9_-]/g, '_'))
  if (!existsSync(dir)) {
    try { mkdirSync(dir, { recursive: true }) } catch (_) {}
  }
  return dir
}

/**
 * 判断书籍或书源信息是否属于 BBS 论坛类书源（如 cool18 / 禁忌书屋等）
 */
function isBbsBookSource(book) {
  if (!book) return false
  const sid = String(book.novelSourceId || book.sourceId || '').toLowerCase()
  const url = String(book.novelUrl || '').toLowerCase()
  const sname = String(book.sourceName || '').toLowerCase()
  return sid.includes('cool18') || url.includes('cool18') || url.includes('bbs') || sname.includes('论坛') || sname.includes('禁忌') || sname.includes('留园')
}

/**
 * 一键将在线连载小说加入书架追更 (免等待全本下载)
 */
export function addSerialBookToShelf(novelInfo) {
  try {
    // 仅针对论坛连载小说纯净化书名（去除【】与后面的分卷章节后缀如 （30-43），恢复为纯净主书名）
    let cleanBookTitle = novelInfo.title || ''
    if (isBbsBookSource(novelInfo)) {
      const bbsParsed = parseBbsChapterInfo(cleanBookTitle)
      if (bbsParsed && bbsParsed.mainName) {
        cleanBookTitle = bbsParsed.mainName
      }
    }

    // 纯净化作者名
    let cleanAuthor = novelInfo.author || '网络作家'
    if (cleanAuthor.includes('作者：') || cleanAuthor.includes('作者:')) {
      cleanAuthor = cleanAuthor.split(/[：:]/)[1]?.trim() || cleanAuthor
    }

    const books = getAllBooks()
    const existing = books.find(b => {
      if (b.novelUrl && novelInfo.novelUrl && b.novelUrl === novelInfo.novelUrl) return true
      if (b.title && cleanBookTitle && b.author && cleanAuthor && b.title === cleanBookTitle && b.author === cleanAuthor) return true
      return false
    })

    if (existing) {
      if (cleanBookTitle && existing.title !== cleanBookTitle && /[（\(][^0-9（\)]*?\d+/.test(existing.title)) {
        updateBook(existing.id, { title: cleanBookTitle, author: cleanAuthor })
        existing.title = cleanBookTitle
        existing.author = cleanAuthor
      }
      return { success: true, alreadyExists: true, book: existing }
    }

    const newBook = {
      id: 'online_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
      title: cleanBookTitle || novelInfo.title,
      author: cleanAuthor,
      cover: novelInfo.cover || null,
      format: 'ONLINE',
      filePath: null,
      novelUrl: novelInfo.novelUrl,
      novelSourceId: novelInfo.sourceId || novelInfo.novelSourceId,
      sourceName: novelInfo.sourceName || '网络书源',
      latestChapter: novelInfo.latestChapterTitle || novelInfo.latestChapter || '',
      totalChapters: novelInfo.chapterCount || novelInfo.totalChapters || 0,
      unreadCount: 0,
      hasUpdate: false,
      addedAt: new Date().toISOString(),
      lastReadAt: new Date().toISOString()
    }

    const res = addBook(newBook)
    if (res && res.success === false && res.book) {
      return { success: true, alreadyExists: true, book: res.book }
    }

    // 🚀 后台全自动异步预热拉取全本目录，更新真实分卷数与章节列表
    setTimeout(() => {
      try {
        getOrFetchBookChapters(newBook.id, true).catch(() => {})
      } catch (_) {}
    }, 100)

    return { success: true, alreadyExists: false, book: newBook }
  } catch (e) {
    return { success: false, error: '加入书架追更失败: ' + e.message }
  }
}

/**
 * 统一标准化章节列表结构，鲁棒兼容纯数组、{ chapters: [...] } 以及 { list: [...] }
 */
function normalizeChapterList(data) {
  if (!data) return []
  if (Array.isArray(data)) return data
  if (Array.isArray(data.chapters)) return data.chapters
  if (Array.isArray(data.list)) return data.list
  return []
}

/**
 * 获取书籍目录（支持本地缓存与在线拉取）
 */
export async function getOrFetchBookChapters(bookId, forceRefresh = false) {
  const book = getBookById(bookId)
  if (!book) return { success: false, error: '未找到书籍' }
  if (!book.novelUrl || !book.novelSourceId) {
    return { success: false, error: '该书籍缺少在线书源网址或书源ID' }
  }

  const cacheDir = getNovelCacheDir(bookId)
  const indexFile = join(cacheDir, 'chapters_index.json')

  // 若不强制刷新且缓存存在，直接返回本地缓存（自动识别并自愈脏缓存）
  if (!forceRefresh && existsSync(indexFile)) {
    try {
      const cached = JSON.parse(readFileSync(indexFile, 'utf-8'))
      if (Array.isArray(cached) && cached.length > 0) {
        const hasDirtyJunk = cached.some(ch => {
          const t = ch?.title || ''
          return t.includes('用户前期主贴') || t.includes('返回禁忌书屋首页') || t.includes('我们联系') || t === '返回主帖'
        })
        const isBbsSource = isBbsBookSource(book)
        const hasBbsTitleFeature = isBbsSource && (/[（\(][^0-9（\)]*?\d+/.test(book.title || '') || (book.latestChapter && /[（\(][^0-9（\)]*?\d+/.test(book.latestChapter)))
        const isSuspiciousSingleChapter = cached.length <= 1 && (isBbsSource || hasBbsTitleFeature)

        // 自动自愈2：若论坛书籍首章起始序号明显大于第1卷（例如从4、10或13章开始），说明严重缺失前置卷，强制在线重拉
        const firstChInfo = (isBbsSource && cached[0]) ? parseBbsChapterInfo(cached[0].title) : null
        const firstChStart = cached[0]?.start !== undefined && cached[0].start > 0 ? cached[0].start : (firstChInfo?.start || 0)
        const isMissingFirstChapters = isBbsSource && firstChStart > 3000

        // 自动自愈：仅针对论坛书源检测上下部交错与分卷区间去重
        let hasPartInterleaving = false
        if (isBbsSource) {
          let seenLowerPart = false
          for (const ch of cached) {
            const t = ch?.title || ''
            const isLower = t.includes('下部') || t.includes('第二部') || t.includes('后传') || t.includes('续')
            const isUpper = t.includes('上部') || t.includes('第一部') || (!isLower && /[（\(][^0-9（\)]*?\d+/.test(t))
            if (isLower) {
              seenLowerPart = true
            } else if (seenLowerPart && isUpper) {
              hasPartInterleaving = true
              break
            }
          }

          // 自动自愈：检测是否出现分卷区间重叠/合集与散帖混排冗余、乱序或标题未规范对齐
          if (cached.length > 1) {
            const dedupped = filterOverlappingBbsChapters(cached)
            // 守护：若首尾 start 存在明显倒序特征，执行翻转
            const firstStart = dedupped[0]?.start || 0
            const lastStart = dedupped[dedupped.length - 1]?.start || 0
            if (firstStart > 0 && lastStart > 0 && firstStart > lastStart) {
              dedupped.reverse()
              dedupped.forEach((c, idx) => { c.index = idx })
            }

            const hasDifferentCount = dedupped.length !== cached.length
            const hasChange = dedupped.some((ch, idx) => ch.url !== cached[idx]?.url || ch.title !== cached[idx]?.title)
            if (hasDifferentCount || hasChange) {
              // 发现本地缓存存在乱序、重复分卷或非规范标题，立即修复本地缓存并持久化
              try {
                writeFileSync(indexFile, JSON.stringify(dedupped, null, 2), 'utf-8')
                updateBook(bookId, {
                  totalChapters: dedupped.length,
                  latestChapter: dedupped[dedupped.length - 1]?.title || ''
                })
                // 目录重排或修复时，清理所有旧的单章缓存，彻底杜绝 index 与正文错位串位
                const oldFiles = readdirSync(cacheDir)
                for (const f of oldFiles) {
                  if (f.startsWith('ch_') && f.endsWith('.json')) {
                    try { rmSync(join(cacheDir, f)) } catch (_) {}
                  }
                }
              } catch (_) {}
              return { success: true, chapters: dedupped, fromCache: true }
            }
          }
        }

        // 自动自愈3：若常规非论坛书源的本地缓存曾被 BBS 去重逻辑、Legado #注释 URL 或顶部倒序最新章节预览污染，强制在线重拉恢复
        const hasCorruptedHashUrl = cached.some(ch => ch?.url && /#[^/]*\//.test(ch.url))
        const firstChNum = cached.length > 20 ? extractChapterNumber(cached[0]?.title) : null
        const tenthChNum = cached.length > 20 ? extractChapterNumber(cached[10]?.title) : null
        const hasTopLatestPreviewOffset = !isBbsSource && firstChNum !== null && tenthChNum !== null && firstChNum > tenthChNum + 50
        const isCorruptedByBbsFilter = !isBbsSource && (
          hasCorruptedHashUrl ||
          hasTopLatestPreviewOffset ||
          cached.some(ch => ch && ch.partNumber !== undefined) ||
          (book.remoteTotalChapters && book.remoteTotalChapters > cached.length && cached.every(ch => /^【.*第?\d+.*】$/.test(ch?.title || '')))
        )

        if (hasDirtyJunk || isSuspiciousSingleChapter || hasPartInterleaving || isMissingFirstChapters || isCorruptedByBbsFilter) {
          // 清理所有旧的正文缓存，避免重新拉取后新目录索引与旧正文错位
          try {
            const oldFiles = readdirSync(cacheDir)
            for (const f of oldFiles) {
              if (f.startsWith('ch_') && f.endsWith('.json')) {
                try { rmSync(join(cacheDir, f)) } catch (_) {}
              }
            }
          } catch (_) {}
        } else {
          return { success: true, chapters: cached, fromCache: true }
        }
      }
    } catch (_) {}
  }

  // 在线从书源拉取目录（若原书源死链/超时且本地缓存缺失或损坏，自动检索健康替代源完成无缝自愈）
  let chapters = []
  let activeSourceId = book.novelSourceId
  let activeSourceName = book.sourceName
  let activeNovelUrl = book.novelUrl
  let activeAuthor = book.author
  let fetchErr = null

  try {
    const rawRes = await getNovelChapters(book.novelUrl, book.novelSourceId)
    chapters = normalizeChapterList(rawRes)
  } catch (e) {
    fetchErr = e
  }

  if (!chapters || chapters.length === 0) {
    try {
      const altRes = await searchAlternativeSources(book.title, book.author, null, null, book.blockedSources || [])
      if (altRes?.success && Array.isArray(altRes.sources) && altRes.sources.length > 0) {
        const expectedMin = book.remoteTotalChapters || book.totalChapters || 1
        const bestAlt = altRes.sources.find(s => s.chapterCount >= expectedMin) || altRes.sources[0]
        if (bestAlt && bestAlt.novelUrl && bestAlt.sourceId) {
          const altRaw = await getNovelChapters(bestAlt.novelUrl, bestAlt.sourceId)
          const altNorm = normalizeChapterList(altRaw)
          if (altNorm && altNorm.length > 0) {
            chapters = altNorm
            activeSourceId = bestAlt.sourceId
            activeSourceName = bestAlt.sourceName || bestAlt.sourceId
            activeNovelUrl = bestAlt.novelUrl
            if ((!activeAuthor || activeAuthor === '未知') && bestAlt.author && bestAlt.author !== '未知') {
              activeAuthor = bestAlt.author
            }
            fetchErr = null
          }
        }
      }
    } catch (_) {}
  }

  if (!chapters || chapters.length === 0) {
    return {
      success: false,
      error: fetchErr ? ('加载章节列表异常: ' + fetchErr.message) : '获取远端章节列表失败或章节为空'
    }
  }

  // 格式化并持久化至本地索引
  const formattedChapters = chapters.map((ch, idx) => ({
    index: idx,
    title: ch.title,
    url: ch.url
  }))

  try {
    writeFileSync(indexFile, JSON.stringify(formattedChapters, null, 2), 'utf-8')
    // 彻底清理旧单章缓存，杜绝新目录索引与旧单章正文错位串位
    const oldFiles = readdirSync(cacheDir)
    for (const f of oldFiles) {
      if (f.startsWith('ch_') && f.endsWith('.json')) {
        try {
          rmSync(join(cacheDir, f))
        } catch (_) {}
      }
    }
  } catch (_) {}

  // 更新书籍的章节总数、最新章节及自愈后的有效书源信息
  const latestTitle = formattedChapters[formattedChapters.length - 1]?.title || ''
  updateBook(bookId, {
    novelSourceId: activeSourceId,
    sourceName: activeSourceName,
    novelUrl: activeNovelUrl,
    author: activeAuthor,
    totalChapters: formattedChapters.length,
    remoteTotalChapters: formattedChapters.length,
    unreadCount: 0,
    hasUpdate: false,
    latestChapter: latestTitle
  })

  return { success: true, chapters: formattedChapters, fromCache: false }
}

/**
 * 获取单章正文（优先内存直通高速缓存，其次本地磁盘缓存，若无则在线请求并存盘）
 */
export async function getOrFetchChapterContent(bookId, chapterIndex, forceFetch = false) {
  let book = getBookById(bookId)
  if (!book) return { success: false, error: '未找到书籍' }

  const cacheDir = getNovelCacheDir(bookId)
  const chapterFile = join(cacheDir, `ch_${chapterIndex}.json`)

  // 1. 获取当前章节列表中该索引对应的元数据 (chapterMeta)
  let chaptersRes = await getOrFetchBookChapters(bookId, false)
  if (!chaptersRes.success) {
    return { success: false, error: chaptersRes.error || '加载章节目录失败' }
  }
  if (!chaptersRes.chapters[chapterIndex]) {
    // 若请求的章节索引超出当前本地缓存目录长度，尝试强制在线刷新一次目录自愈
    const refreshRes = await getOrFetchBookChapters(bookId, true)
    if (refreshRes.success && refreshRes.chapters?.[chapterIndex]) {
      chaptersRes = refreshRes
    } else {
      return {
        success: false,
        error: `未找到第 ${chapterIndex + 1} 章的信息（当前书源共 ${chaptersRes.chapters?.length || 0} 章，建议点击顶部「换源」切换其他书源）`
      }
    }
  }

  // 重新读取可能已被目录自愈更新过书源的 book 对象
  book = getBookById(bookId) || book
  const chapterMeta = chaptersRes.chapters[chapterIndex]
  const memoryCacheKey = `${bookId}_ch_${chapterIndex}_${book.novelSourceId || ''}`

  // 2. ⚡ 内存直通高速缓存检查（毫秒级瞬开）：若命中且 URL 一致，耗时 < 1ms，0 磁盘 I/O，0 额外正则清洗
  if (!forceFetch && recentChapterContentMemoryCache.has(memoryCacheKey)) {
    const memItem = recentChapterContentMemoryCache.get(memoryCacheKey)
    if (memItem && (!chapterMeta.url || memItem.url === chapterMeta.url)) {
      return {
        success: true,
        title: memItem.title || chapterMeta.title,
        content: memItem.content,
        fromCache: true
      }
    }
  }

  // 3. 检查本地磁盘缓存（严格校验 URL 与分卷范围，杜绝错位脏缓存）
  if (!forceFetch && existsSync(chapterFile)) {
    try {
      const data = JSON.parse(readFileSync(chapterFile, 'utf-8'))
      if (data && data.content && data.content.length > 10) {
        let isCacheValid = isCachedChapterDataValid(data, chapterMeta)

        if (isCacheValid) {
          const cleaned = applyReplaceRules(data.content, { bookTitle: book.title, sourceName: book.sourceName })
          const resObj = {
            success: true,
            title: data.title || chapterMeta.title,
            content: cleaned,
            fromCache: true
          }
          // 写入内存直通高速缓存，供后续来回翻页 0 磁盘 I/O 秒开
          setMemoryChapterCache(memoryCacheKey, {
            title: resObj.title,
            url: chapterMeta.url,
            content: cleaned
          })
          return resObj
        }
      }
    } catch (_) {}
  }

  try {
    const rawContent = await getChapterContent(chapterMeta.url, book.novelSourceId, chapterMeta.title)
    if (!rawContent || rawContent.trim().length === 0) {
      return { success: false, error: '获取到的章节正文为空' }
    }

    const cleanedContent = applyReplaceRules(rawContent, { bookTitle: book.title, sourceName: book.sourceName })

    const resultData = {
      index: chapterIndex,
      title: chapterMeta.title,
      url: chapterMeta.url,
      content: cleanedContent,
      fetchedAt: new Date().toISOString()
    }

    // 存入本地缓存前校验当前书籍的书源是否已被用户更换，杜绝换源后慢速旧请求脏写入新源缓存
    try {
      const currentBook = getBookById(bookId)
      if (currentBook && currentBook.novelSourceId === book.novelSourceId) {
        writeFileSync(chapterFile, JSON.stringify(resultData, null, 2), 'utf-8')
      }
    } catch (_) {}

    // 写入内存直通高速缓存
    setMemoryChapterCache(memoryCacheKey, {
      title: chapterMeta.title,
      url: chapterMeta.url,
      content: cleanedContent
    })

    return {
      success: true,
      title: chapterMeta.title,
      content: cleanedContent,
      fromCache: false
    }
  } catch (e) {
    return { success: false, error: '章节加载失败: ' + e.message }
  }
}

/**
 * 静默预加载后 N 章（2 线程并发拉取，窗口扩大至 5 章，不阻塞当前阅读）
 */
export async function preloadNextChapters(bookId, currentIndex, count = 5) {
  setTimeout(async () => {
    const targets = []
    for (let i = 1; i <= count; i++) {
      targets.push(currentIndex + i)
    }

    // 2 线程并发静默拉取
    const worker = async () => {
      while (targets.length > 0) {
        const targetIndex = targets.shift()
        if (targetIndex === undefined) break
        try {
          const cacheDir = getNovelCacheDir(bookId)
          const chapterFile = join(cacheDir, `ch_${targetIndex}.json`)
          if (!existsSync(chapterFile)) {
            await getOrFetchChapterContent(bookId, targetIndex, false)
          }
        } catch (_) {}
      }
    }

    await Promise.all([worker(), worker()])
  }, 100)
}

/**
 * 校验单章本地缓存数据与当前目录元数据是否一致（杜绝 URL 或分卷错位脏缓存）
 */
function isCachedChapterDataValid(data, chapterMeta) {
  if (!data) return false
  if (chapterMeta) {
    if (data.url && chapterMeta.url && data.url !== chapterMeta.url) {
      return false
    }
    if (!data.url && chapterMeta.url) {
      return false
    }
    if (chapterMeta.title) {
      const metaHasRange = /[【\[（\(][^0-9【\[（\(]*?\d+/.test(chapterMeta.title)
      const cachedHasRange = /[【\[（\(][^0-9【\[（\(]*?\d+/.test(data.title || '')
      if (metaHasRange && !cachedHasRange) {
        return false
      }
    }
  }
  return true
}

/**
 * 阿拉伯数字转中文数字辅助（支持 0 ~ 99999）
 */
function arabicToChinese(num) {
  if (!Number.isInteger(num) || num < 0 || num > 99999) return null
  const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九']
  const units = ['', '十', '百', '千', '万']
  if (num === 0) return '零'
  const str = String(num)
  let res = ''
  let zeroFlag = false
  for (let i = 0; i < str.length; i++) {
    const d = parseInt(str[i], 10)
    const pos = str.length - 1 - i
    if (d === 0) {
      zeroFlag = true
    } else {
      if (zeroFlag) {
        res += '零'
        zeroFlag = false
      }
      if (d === 1 && pos === 1 && str.length === 2) {
        res += units[pos]
      } else {
        res += digits[d] + units[pos]
      }
    }
  }
  return res
}

/**
 * 构建书内离线搜索变体（支持原词、简体化、以及 第005章 / 第5章 / 第五章 等等价章节号变体）
 */
function buildOfflineSearchQuery(rawKeyword) {
  const simplified = toSimplified(rawKeyword)
  const variantSet = new Set([rawKeyword, simplified])
  let targetChapterNum = null

  const chapterMatch = simplified.match(/第\s*([0-9零一二两三四五六七八九十百千]+)\s*([章节回卷])/)
  if (chapterMatch) {
    const num = chineseToArabic(chapterMatch[1])
    if (num !== null && num > 0) {
      targetChapterNum = num
      const unit = chapterMatch[2]
      const prefix = simplified.slice(0, chapterMatch.index)
      const suffix = simplified.slice(chapterMatch.index + chapterMatch[0].length)
      const trimmedSuffix = suffix.trimStart()
      const cnNum = arabicToChinese(num)
      const numForms = Array.from(new Set([
        String(num),
        String(num).padStart(2, '0'),
        String(num).padStart(3, '0'),
        String(num).padStart(4, '0'),
        ...(cnNum ? [cnNum] : [])
      ]))

      for (const nf of numForms) {
        variantSet.add(`${prefix}第${nf}${unit}${suffix}`)
        variantSet.add(`${prefix}第 ${nf} ${unit}${suffix}`)
        if (trimmedSuffix !== suffix) {
          variantSet.add(`${prefix}第${nf}${unit}${trimmedSuffix}`)
        }
      }
    }
  } else if (/^\d{1,5}$/.test(simplified)) {
    const num = parseInt(simplified, 10)
    if (num > 0) targetChapterNum = num
  }

  const lowerVariants = Array.from(variantSet)
    .map(v => v.trim().toLowerCase())
    .filter(Boolean)

  return { lowerVariants, targetChapterNum }
}

/**
 * 在文本中扫描关键词变体命中并生成精确偏移摘要
 */
function findMatchesInText(text, lowerVariants, { chapterIndex, chapterTitle, matchType, maxHits }) {
  if (!text || lowerVariants.length === 0) return []
  const lowerText = text.toLowerCase()
  const hits = []
  let cursor = 0

  while (cursor < lowerText.length && hits.length < maxHits) {
    let bestPos = -1
    let bestVarLen = 0

    for (const v of lowerVariants) {
      const idx = lowerText.indexOf(v, cursor)
      if (idx !== -1 && (bestPos === -1 || idx < bestPos || (idx === bestPos && v.length > bestVarLen))) {
        bestPos = idx
        bestVarLen = v.length
      }
    }

    if (bestPos === -1) break

    const matchText = text.slice(bestPos, bestPos + bestVarLen)
    const ctxStart = Math.max(0, bestPos - 28)
    const ctxEnd = Math.min(text.length, bestPos + bestVarLen + 28)
    const rawBefore = text.slice(ctxStart, bestPos).replace(/\s*\r?\n\s*/g, ' ')
    const rawMatch = matchText.replace(/\s*\r?\n\s*/g, ' ')
    const rawAfter = text.slice(bestPos + bestVarLen, ctxEnd).replace(/\s*\r?\n\s*/g, ' ')
    const prefixEllipsis = ctxStart > 0 ? '...' : ''
    const suffixEllipsis = ctxEnd < text.length ? '...' : ''

    hits.push({
      chapterIndex,
      chapterTitle,
      matchType,
      charOffset: bestPos,
      matchText,
      matchedKeyword: matchText,
      excerpt: prefixEllipsis + rawBefore + rawMatch + rawAfter + suffixEllipsis,
      snippetMatchStart: prefixEllipsis.length + rawBefore.length
    })

    cursor = bestPos + Math.max(1, bestVarLen)
  }

  return hits
}

/**
 * 仅从本地离线缓存检索在线小说（不发起任何网络请求）
 */
export async function searchBookOfflineCache(bookId, keyword, options = {}) {
  const rawKeyword = String(keyword ?? '').trim()
  if (!bookId) {
    return { success: false, error: '缺少书籍 ID', results: [], scannedChapters: 0, totalChapters: 0, truncated: false }
  }
  if (!rawKeyword) {
    return { success: true, results: [], scannedChapters: 0, totalChapters: 0, truncated: false }
  }

  const book = getBookById(bookId)
  if (!book) {
    return { success: false, error: '未找到书籍', results: [], scannedChapters: 0, totalChapters: 0, truncated: false }
  }

  const maxResults = Math.max(1, Math.min(500, Number(options.maxResults) || 200))
  const maxPerChapter = Math.max(1, Number(options.maxPerChapter) || 15)
  const includeToc = options.includeToc !== false

  const cacheDir = join(getPortableDataDir(), 'novel_cache', String(bookId).replace(/[^a-zA-Z0-9_-]/g, '_'))
  if (!existsSync(cacheDir)) {
    return {
      success: true,
      results: [],
      scannedChapters: 0,
      totalChapters: book.totalChapters || 0,
      truncated: false
    }
  }

  // 1. 仅读取本地目录索引（不触发远端刷新）
  let chapters = []
  const indexFile = join(cacheDir, 'chapters_index.json')
  if (existsSync(indexFile)) {
    try {
      const rawIdx = JSON.parse(await readFileAsync(indexFile, 'utf-8'))
      chapters = normalizeChapterList(rawIdx)
    } catch (_) {}
  }

  const chapterMetaMap = new Map()
  chapters.forEach((ch, idx) => {
    const chIdx = typeof ch?.index === 'number' ? ch.index : idx
    chapterMetaMap.set(chIdx, ch)
  })

  const { lowerVariants, targetChapterNum } = buildOfflineSearchQuery(rawKeyword)
  const results = []
  let truncated = false

  // 2. 检索本地目录标题（含章节号与BBS区间匹配，如 【1-5】 对第5章的匹配）
  if (includeToc && chapters.length > 0) {
    for (let i = 0; i < chapters.length; i++) {
      if (results.length >= maxResults) {
        truncated = true
        break
      }
      const ch = chapters[i]
      const chIdx = typeof ch?.index === 'number' ? ch.index : i
      const title = String(ch?.title || '')
      if (!title) continue

      let tocHits = findMatchesInText(title, lowerVariants, {
        chapterIndex: chIdx,
        chapterTitle: title,
        matchType: 'toc',
        maxHits: 1
      })

      if (tocHits.length === 0) {
        const simplifiedTitle = toSimplified(title)
        if (simplifiedTitle !== title) {
          tocHits = findMatchesInText(simplifiedTitle, lowerVariants, {
            chapterIndex: chIdx,
            chapterTitle: title,
            matchType: 'toc',
            maxHits: 1
          })
        }
      }

      if (tocHits.length === 0 && targetChapterNum !== null) {
        const rangeMatch = title.match(/[【\[（\(]?\s*(\d+)\s*[-－~～—至到]\s*(\d+)\s*[】\]）\)]?/)
        if (rangeMatch) {
          const start = parseInt(rangeMatch[1], 10)
          const end = parseInt(rangeMatch[2], 10)
          if (start <= end && (end - start) <= 1000 && targetChapterNum >= start && targetChapterNum <= end) {
            tocHits.push({
              chapterIndex: chIdx,
              chapterTitle: title,
              matchType: 'toc',
              charOffset: rangeMatch.index,
              matchText: rangeMatch[0],
              matchedKeyword: rangeMatch[0],
              excerpt: title,
              snippetMatchStart: rangeMatch.index
            })
          }
        } else if (extractChapterNumber(title) === targetChapterNum) {
          tocHits.push({
            chapterIndex: chIdx,
            chapterTitle: title,
            matchType: 'toc',
            charOffset: 0,
            matchText: title,
            matchedKeyword: title,
            excerpt: title,
            snippetMatchStart: 0
          })
        }
      }

      for (const hit of tocHits) {
        if (results.length >= maxResults) {
          truncated = true
          break
        }
        results.push(hit)
      }
    }
  }

  // 3. 扫描本地 ch_*.json 缓存正文（按章节索引升序，每批 8 个并发异步读取）
  let cachedFiles = []
  try {
    const files = readdirSync(cacheDir)
    for (const file of files) {
      const m = file.match(/^ch_(\d+)\.json$/)
      if (m) {
        cachedFiles.push({ idx: parseInt(m[1], 10), file })
      }
    }
    cachedFiles.sort((a, b) => a.idx - b.idx)
  } catch (_) {}

  const scannedChapters = cachedFiles.length
  const totalChapters = Math.max(chapters.length, book.totalChapters || 0, scannedChapters)
  const BATCH_SIZE = 8

  for (let i = 0; i < cachedFiles.length; i += BATCH_SIZE) {
    if (results.length >= maxResults) {
      truncated = true
      break
    }

    const batch = cachedFiles.slice(i, i + BATCH_SIZE)
    const batchHitsList = await Promise.all(batch.map(async ({ idx, file }) => {
      const chapterMeta = chapterMetaMap.get(idx) || null
      const memoryCacheKey = `${bookId}_ch_${idx}_${book.novelSourceId || ''}`
      let content = ''
      let chapterTitle = chapterMeta?.title || `第 ${idx + 1} 章`

      // 优先复用高速内存缓存
      if (recentChapterContentMemoryCache.has(memoryCacheKey)) {
        const memItem = recentChapterContentMemoryCache.get(memoryCacheKey)
        if (memItem && memItem.content && (!chapterMeta?.url || memItem.url === chapterMeta.url)) {
          content = memItem.content
          chapterTitle = memItem.title || chapterTitle
        }
      }

      if (!content) {
        try {
          const data = JSON.parse(await readFileAsync(join(cacheDir, file), 'utf-8'))
          if (!data || !data.content || data.content.length <= 10) return []
          if (!isCachedChapterDataValid(data, chapterMeta)) return []
          content = applyReplaceRules(data.content, { bookTitle: book.title, sourceName: book.sourceName })
          chapterTitle = data.title || chapterTitle
        } catch (_) {
          return []
        }
      }

      if (!content) return []
      return findMatchesInText(content, lowerVariants, {
        chapterIndex: idx,
        chapterTitle,
        matchType: 'content',
        maxHits: maxPerChapter
      })
    }))

    for (const hits of batchHitsList) {
      for (const hit of hits) {
        if (results.length >= maxResults) {
          truncated = true
          break
        }
        results.push(hit)
      }
      if (truncated) break
    }
  }

  return {
    success: true,
    results,
    scannedChapters,
    totalChapters,
    truncated
  }
}

/**
 * 获取书籍本地离线缓存状态
 */
export function getBookCacheStatus(bookId) {
  const cacheDir = getNovelCacheDir(bookId)
  if (!existsSync(cacheDir)) {
    return { cachedCount: 0, cachedIndices: [], totalBytes: 0 }
  }

  try {
    const files = readdirSync(cacheDir)
    const cachedIndices = []
    let totalBytes = 0

    for (const file of files) {
      const match = file.match(/^ch_(\d+)\.json$/)
      if (match) {
        cachedIndices.push(parseInt(match[1], 10))
        try {
          const st = statSync(join(cacheDir, file))
          totalBytes += st.size
        } catch (_) {}
      }
    }

    return {
      cachedCount: cachedIndices.length,
      cachedIndices: cachedIndices.sort((a, b) => a - b),
      totalBytes
    }
  } catch (_) {
    return { cachedCount: 0, cachedIndices: [], totalBytes: 0 }
  }
}

/**
 * 清除某本书的离线缓存
 */
export function clearBookOfflineCache(bookId) {
  try {
    const cacheDir = getNovelCacheDir(bookId)
    if (existsSync(cacheDir)) {
      const files = readdirSync(cacheDir)
      for (const file of files) {
        if (file.startsWith('ch_')) {
          try { rmSync(join(cacheDir, file)) } catch (_) {}
        }
      }
    }
    return { success: true }
  } catch (e) {
    return { success: false, error: e.message }
  }
}

// 记录当前活跃的批量缓存任务状态与控制器 (用于取消与状态拉取)
const activeBatchCacheTasks = new Map()

/**
 * 获取指定书籍的离线批量预缓存任务状态
 */
export function getOfflineBatchCacheTask(bookId) {
  const taskKey = `cache_${bookId}`
  const task = activeBatchCacheTasks.get(taskKey)
  if (!task) {
    return { isRunning: false, finished: false, done: 0, total: 0, currentTitle: '' }
  }
  return {
    isRunning: !!task.isRunning,
    done: task.done || 0,
    total: task.total || 0,
    currentTitle: task.currentTitle || '',
    finished: !!task.finished,
    cancelled: !!task.cancelled
  }
}

/**
 * 启动类似阅读 3.0 的离线批量预缓存任务
 * @param {string} bookId 书籍 ID
 * @param {number} startIndex 起始章节索引
 * @param {number} count 需缓存的章节数量 (-1 代表全部未下载)
 * @param {function} onProgress 进度回调通知
 */
export async function startOfflineBatchCache(bookId, startIndex, count, onProgress) {
  const chaptersRes = await getOrFetchBookChapters(bookId, false)
  if (!chaptersRes.success) {
    return { success: false, error: chaptersRes.error }
  }

  const allChapters = chaptersRes.chapters
  const total = allChapters.length

  // 计算要下载的章节索引列表
  let endIndex = count === -1 ? total : Math.min(total, startIndex + count)
  const targetIndices = []
  const cacheStatus = getBookCacheStatus(bookId)
  const cachedSet = new Set(cacheStatus.cachedIndices)

  for (let idx = startIndex; idx < endIndex; idx++) {
    if (!cachedSet.has(idx)) {
      targetIndices.push(idx)
    }
  }

  const taskKey = `cache_${bookId}`

  // 若之前已有正在运行的同名任务，先发送取消信号
  const existingTask = activeBatchCacheTasks.get(taskKey)
  if (existingTask && existingTask.isRunning && existingTask.cancelToken) {
    existingTask.cancelToken.isCancelled = true
    existingTask.isRunning = false
  }

  if (targetIndices.length === 0) {
    activeBatchCacheTasks.set(taskKey, {
      bookId,
      isRunning: false,
      done: 0,
      total: 0,
      finished: true,
      cancelled: false,
      message: '所选范围已全部离线缓存就绪'
    })
    onProgress?.({
      bookId,
      done: 0,
      total: 0,
      finished: true,
      message: '所选范围已全部离线缓存就绪'
    })
    return { success: true, downloadedCount: 0, message: '无需重复下载' }
  }

  const cancelToken = { isCancelled: false }
  const currentTask = {
    bookId,
    cancelToken,
    isRunning: true,
    done: 0,
    total: targetIndices.length,
    currentTitle: allChapters[targetIndices[0]]?.title || '',
    finished: false,
    cancelled: false,
    startTime: Date.now()
  }
  activeBatchCacheTasks.set(taskKey, currentTask)

  const CONCURRENCY = 3
  let doneCount = 0

  // 异步在后台并发队列执行，不阻塞调用端
  ;(async () => {
    try {
      for (let i = 0; i < targetIndices.length; i += CONCURRENCY) {
        if (cancelToken.isCancelled) {
          currentTask.isRunning = false
          currentTask.cancelled = true
          onProgress?.({ bookId, done: doneCount, total: targetIndices.length, cancelled: true })
          break
        }

        const chunk = targetIndices.slice(i, i + CONCURRENCY)
        await Promise.all(
          chunk.map(async (chIdx) => {
            try {
              await getOrFetchChapterContent(bookId, chIdx, false)
            } catch (_) {}
            doneCount++
            const currentTitle = allChapters[chIdx]?.title || ''
            currentTask.done = doneCount
            currentTask.currentTitle = currentTitle
            const isFinished = doneCount === targetIndices.length
            if (isFinished) {
              currentTask.isRunning = false
              currentTask.finished = true
            }
            onProgress?.({
              bookId,
              done: doneCount,
              total: targetIndices.length,
              currentTitle,
              finished: isFinished
            })
          })
        )
      }
    } catch (_) {
    } finally {
      if (!cancelToken.isCancelled) {
        currentTask.isRunning = false
        currentTask.finished = true
      }
    }
  })()

  return {
    success: true,
    totalToDownload: targetIndices.length,
    message: '离线缓存任务已在后台启动'
  }
}

/**
 * 取消离线批量缓存任务
 */
export function cancelOfflineBatchCache(bookId) {
  const taskKey = `cache_${bookId}`
  const task = activeBatchCacheTasks.get(taskKey)
  if (task && task.isRunning) {
    if (task.cancelToken) task.cancelToken.isCancelled = true
    task.isRunning = false
    task.cancelled = true
    return { success: true, message: '已取消离线缓存任务' }
  }
  return { success: false, message: '未找到正在进行的离线缓存任务' }
}

// 已探活验证的书源目录内存缓存（key: `${sourceId}_${novelUrl}` -> { chapters, timestamp }），点击“切换”时零网络耗时秒切
const verifiedChaptersCache = new Map()
const VERIFIED_TOC_TTL_MS = 15 * 60 * 1000

// 跨次换源同 URL 短时目录弱缓存（TTL 60 秒），减轻目标站并发探活压力
const recentTocCache = new Map()
const RECENT_TOC_TTL_MS = 60 * 1000

// 书源运行期健康度与响应延迟缓存（key: sourceId -> { okCount, failCount, avgLatencyMs, lastUpdatedAt }）
const sourceHealthMap = new Map()

function getSourceHealthFilePath() {
  return join(getPortableDataDir(), 'source_health.json')
}

function loadSourceHealthFromDisk() {
  try {
    const p = getSourceHealthFilePath()
    if (existsSync(p)) {
      const data = JSON.parse(readFileSync(p, 'utf-8'))
      if (typeof data === 'object' && data !== null) {
        for (const [k, v] of Object.entries(data)) {
          sourceHealthMap.set(k, v)
        }
      }
    }
  } catch (_) {}
}

// 初始化时从本地存储恢复书源健康度与死站记录
loadSourceHealthFromDisk()

let saveHealthTimer = null
function scheduleSaveSourceHealth() {
  if (saveHealthTimer) return
  saveHealthTimer = setTimeout(() => {
    saveHealthTimer = null
    try {
      const obj = Object.fromEntries(sourceHealthMap.entries())
      writeFileSync(getSourceHealthFilePath(), JSON.stringify(obj, null, 2), 'utf-8')
    } catch (_) {}
  }, 2500)
}

function recordSourceHealth(sourceId, isSuccess, latencyMs = 2000) {
  if (!sourceId) return
  const prev = sourceHealthMap.get(sourceId) || { okCount: 0, failCount: 0, avgLatencyMs: 2500, lastUpdatedAt: 0 }
  if (isSuccess) {
    const nextOk = prev.okCount + 1
    const nextAvg = prev.okCount === 0
      ? latencyMs
      : Math.round(prev.avgLatencyMs * 0.6 + latencyMs * 0.4)
    sourceHealthMap.set(sourceId, {
      okCount: nextOk,
      failCount: 0,
      avgLatencyMs: nextAvg,
      lastUpdatedAt: Date.now()
    })
  } else {
    sourceHealthMap.set(sourceId, {
      ...prev,
      failCount: prev.failCount + 1,
      lastUpdatedAt: Date.now()
    })
  }
  scheduleSaveSourceHealth()
}

/**
 * 快速搜索可用替代书源（专用于换源弹窗）
 * 具备：严格书名匹配（杜绝假源）、核心源与健康快源优先、36并发池防拥堵、实时目录探活预检、流式推送真实可用源
 */
export async function searchAlternativeSources(title, author, currentChapterTitle = null, currentChapterIndex = null, blockedSources = [], onSourceFound = null) {
  // 向下兼容参数顺序
  if (typeof currentChapterTitle === 'function') {
    onSourceFound = currentChapterTitle
    currentChapterTitle = null
    currentChapterIndex = null
    blockedSources = []
  } else if (typeof currentChapterIndex === 'function') {
    onSourceFound = currentChapterIndex
    currentChapterIndex = null
    blockedSources = []
  } else if (typeof blockedSources === 'function') {
    onSourceFound = blockedSources
    blockedSources = []
  }

  try {
    const sources = getEnabledSources()
    if (!sources || sources.length === 0) {
      return { success: true, sources: [] }
    }

    // 构建该书籍已屏蔽书源标识集合（支持 sourceId、novelUrl 或两者组合匹配）
    const blockedSet = new Set()
    if (Array.isArray(blockedSources)) {
      blockedSources.forEach(b => {
        if (typeof b === 'string') {
          blockedSet.add(b)
        } else if (b && typeof b === 'object') {
          if (b.sourceId) blockedSet.add(b.sourceId)
          if (b.novelUrl) blockedSet.add(b.novelUrl)
          if (b.sourceId && b.novelUrl) blockedSet.add(`${b.sourceId}_${b.novelUrl}`)
        }
      })
    }

    const isSourceBlocked = (sourceId, novelUrl) => {
      if (blockedSet.size === 0) return false
      if (sourceId && blockedSet.has(sourceId)) return true
      if (novelUrl && blockedSet.has(novelUrl)) return true
      if (sourceId && novelUrl && blockedSet.has(`${sourceId}_${novelUrl}`)) return true
      return false
    }

    // 智能提取纯净主干书名（剥离论坛分卷长缀与作者标注）
    let searchBaseName = title || ''
    if (searchBaseName.includes('（') || searchBaseName.includes('(')) {
      searchBaseName = searchBaseName.replace(/[【】\[\]]/g, ' ').split(/[（\(]/)[0].trim()
    }
    searchBaseName = searchBaseName.replace(/作者[：:].*$/, '').replace(/\s*\d+.*$/, '').trim()

    // 智能清洗书名符号与修饰词，统一转为简体小写对比
    const pureTitle = toSimplified((searchBaseName || title || '').replace(/[《》\s【】()（）[\]]/g, '')).trim().toLowerCase()
    const cleanAuthor = toSimplified((author || '').replace(/[《》\s【】()（）[\]]/g, '')).trim().toLowerCase()
    const foundSources = []
    const seen = new Set()

    // 1. 条件 1：书名一致校验
    const isValidCandidateTitle = (candTitle) => {
      if (!candTitle) return false
      let candClean = candTitle
      if (candClean.includes('（') || candClean.includes('(')) {
        candClean = candClean.replace(/[【】\[\]]/g, ' ').split(/[（\(]/)[0].trim()
      }
      candClean = candClean.replace(/作者[：:].*$/, '').replace(/\s*\d+.*$/, '').trim()
      const candPure = toSimplified(candClean.replace(/[《》\s【】()（）[\]]/g, '')).trim().toLowerCase()
      if (!candPure || candPure.length < 2) return false
      
      const junkWords = ['首页', '排行榜', '书架', '分类', '搜索', '全本', '完本', '书库', '个人中心', '登录', '注册', '书单', '电脑版', '手机版', '更新列表', '最新更新']
      if (junkWords.some(j => candPure === j)) return false

      // 完全相同
      if (candPure === pureTitle || candPure.includes(pureTitle) || pureTitle.includes(candPure)) return true

      // 仅允许剥除通用非核心后缀后完全相同 (如 "新官路商途(全本)", "新官路商途全文阅读")
      const stripped = candPure.replace(/(全文阅读|最新章节|笔趣阁|txt下载|全本|完结|连载|精校版|无弹窗|无广告)/g, '').trim()
      if (stripped === pureTitle || stripped.includes(pureTitle) || pureTitle.includes(stripped)) return true

      return false
    }

    // 2. 条件 2：作者一致校验（若源作者缺失，书名和章节名一致亦可保留；若作者明确冲突则排除）
    const isAuthorMismatched = (candAuthor) => {
      if (!cleanAuthor || cleanAuthor === '未知') return false
      // 若候选源作者缺失、为空、或为通用占位词（如未知、佚名、网络作家），放行进入章节名一致性校验
      if (!candAuthor) return false
      const c = toSimplified(candAuthor.replace(/[《》\s【】()（）[\]]/g, '')).trim().toLowerCase()
      if (!c || c === '未知' || c === '佚名' || c === '网络作家' || c === '无') {
        return false
      }
      // 若候选源有具体作者名，且双方均有内容，检查是否相符
      if (cleanAuthor.length >= 1 && c.length >= 1) {
        if (cleanAuthor === c || cleanAuthor.includes(c) || c.includes(cleanAuthor)) {
          return false // 作者相符
        }
      }
      // 作者明确存在且与原作者冲突（如原作者是更俗，候选源写着辰东），判定为不同作品予以过滤
      return true
    }

    // 3. 条件 3：章节名一致校验 (确保该书源目录中能找到当前正在阅读的章节)
    const hasMatchingChapter = (chapterList, targetTitle) => {
      if (!targetTitle) return true
      const cleanCurrent = targetTitle.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
      const currNum = extractChapterNumber(targetTitle)
      const currentSubTitle = targetTitle.replace(/[第\s0-9零一二两三四五六七八九十百千章节回卷.、:：_-]/g, '').trim()

      for (let i = 0; i < chapterList.length; i++) {
        const ch = chapterList[i]
        const cleanTarget = (ch.title || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
        // 完全匹配
        if (cleanTarget === cleanCurrent && cleanTarget.length > 0) return true

        // 章节序号完全一致
        const targetNum = extractChapterNumber(ch.title)
        if (currNum !== null && targetNum !== null && currNum === targetNum) {
          return true
        }

        // 副标题关键词匹配
        const targetSubTitle = (ch.title || '').replace(/[第\s0-9零一二两三四五六七八九十百千章节回卷.、:：_-]/g, '').trim()
        if (currentSubTitle.length >= 2 && targetSubTitle.includes(currentSubTitle)) {
          return true
        }
      }
      return false
    }

    // 优先将核心原生源与高健康度/低延迟书源排在前面，确保秒级召回高质量源
    const prioritySourceIds = new Set(['fast_search', 'fastSearch', 'super_source', 'superSource', 'biquge', 'dingdian'])
    const getSourcePriorityScore = (src) => {
      let score = 0
      const id = src?.id || ''
      const name = src?.name || ''
      if (prioritySourceIds.has(id)) score += 5000

      // 运行期健康度与响应延迟动态加权
      const health = sourceHealthMap.get(id)
      if (health) {
        if (health.okCount > 0) {
          score += 2500 + Math.max(0, 3500 - (health.avgLatencyMs || 2000))
        }
        if (health.failCount > 0 && health.okCount === 0) {
          score -= Math.min(4000, health.failCount * 1500)
        }
      }

      // 优质通用小说源关键词提权，失效/小众慢站降权
      if (/笔趣|顶点|看书|书包|飘天|书荒|全本|阅读|中文|小说|言情|起点|纵横/i.test(name)) {
        score += 800
      }
      if (/PO18|海棠|115|13小说|2K|漫画|有声|听书/i.test(name)) {
        score -= 900
      }

      // 参考书源规则自带的测速耗时指标 respondTime
      const rt = Number(src?.rule?.rawLegadoRule?.respondTime || src?.rule?.respondTime || 0)
      if (rt > 0 && rt < 4000) {
        score += Math.round((4000 - rt) / 4)
      } else if (rt > 15000) {
        score -= 800
      }

      return score
    }

    const sortedSources = [...sources].sort((a, b) => getSourcePriorityScore(b) - getSourcePriorityScore(a))
    // 同一详情页 URL 探活请求去重共享（避免多个同站镜像书源对同一 novelUrl 重复发起网络请求）
    const inFlightTocByUrl = new Map()

    // 单源快速搜索 + 实时目录探活预检（支持极速专道与候选精简探活）
    const searchOne = async (src, isExpress = false) => {
      const startTs = Date.now()
      try {
        const searchKw = searchBaseName || title
        const promise = src.search(searchKw)
        const searchTimeoutMs = isExpress ? 2800 : 3800
        const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), searchTimeoutMs))
        const res = await Promise.race([promise, timeout])
        if (Array.isArray(res) && res.length > 0) {
          // ⚡ 单源候选精简探活：按匹配度打分，单源仅探活最匹配的前 1~2 项，削减 70% 冗余网络抓取
          const scoredCandidates = []
          for (const item of res) {
            if (!item) continue
            // 校验条件 1：书名一致
            if (!isValidCandidateTitle(item.title)) continue
            // 校验条件 2：检测作者是否明确冲突
            const isAuthorConflict = isAuthorMismatched(item.author)

            const novelUrl = item.novelUrl || item.url
            if (!novelUrl || !novelUrl.startsWith('http')) continue
            const sourceId = item.source || src.id

            // 过滤已被当前书籍屏蔽的书源（标记为采集有问题）
            if (isSourceBlocked(sourceId, novelUrl)) continue

            let matchScore = 0
            const itemTitle = toSimplified((item.title || '').trim().toLowerCase())
            const targetTitle = toSimplified((title || '').trim().toLowerCase())
            if (itemTitle === targetTitle) matchScore += 100
            else if (itemTitle.includes(targetTitle)) matchScore += 50

            if (!isAuthorConflict) {
              matchScore += 80
              const itemAuthor = toSimplified((item.author || '').trim().toLowerCase())
              if (cleanAuthor && itemAuthor && (itemAuthor.includes(cleanAuthor) || cleanAuthor.includes(itemAuthor))) {
                matchScore += 100
              }
            } else {
              matchScore -= 60
            }

            scoredCandidates.push({ item, isAuthorConflict, novelUrl, sourceId, matchScore })
          }

          // 单源只探活匹配度最高的前 2 个候选
          scoredCandidates.sort((a, b) => b.matchScore - a.matchScore)
          const candidatesToVerify = scoredCandidates.slice(0, 2)

          for (const { item, isAuthorConflict, novelUrl, sourceId } of candidatesToVerify) {
            const key = `${sourceId}_${novelUrl}`
            if (seen.has(key)) continue
            seen.add(key)

            // 关键：实时探活预检，验证真实目录是否可用以及最新章节信息（优先命中跨次短时弱缓存）
            try {
              const normUrlKey = novelUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
              let norm = null
              const cachedRecent = recentTocCache.get(normUrlKey)
              if (cachedRecent && (Date.now() - cachedRecent.timestamp < RECENT_TOC_TTL_MS)) {
                norm = cachedRecent.chapters
              } else {
                let tocPromise = inFlightTocByUrl.get(normUrlKey)
                if (!tocPromise) {
                  const verifyTimeoutMs = isExpress ? 3200 : 4500
                  const verifyTimeout = new Promise((_, reject) => setTimeout(() => reject(new Error('verify timeout')), verifyTimeoutMs))
                  tocPromise = Promise.race([
                    getNovelChapters(novelUrl, item.source || src.id),
                    verifyTimeout
                  ]).then(raw => {
                    const list = normalizeChapterList(raw)
                    if (list && list.length > 0) {
                      recentTocCache.set(normUrlKey, { chapters: list, timestamp: Date.now() })
                      if (recentTocCache.size > 120) {
                        const oldest = recentTocCache.keys().next().value
                        if (oldest) recentTocCache.delete(oldest)
                      }
                    }
                    return list
                  })
                  inFlightTocByUrl.set(normUrlKey, tocPromise)
                }
                norm = await tocPromise
              }
              if (norm && norm.length > 0) {
                // 缓存已探活验证的目录列表（有效期 15 分钟），供点击“切换”时零网络延迟秒切
                if (verifiedChaptersCache.size >= 80) {
                  const oldestKey = verifiedChaptersCache.keys().next().value
                  if (oldestKey) verifiedChaptersCache.delete(oldestKey)
                }
                verifiedChaptersCache.set(key, {
                  chapters: norm,
                  timestamp: Date.now()
                })
                recordSourceHealth(src.id, true, Date.now() - startTs)

                // 校验条件 3：章节名一致（核心指标，若目录不包含当前章节则坚决过滤）
                if (currentChapterTitle && !hasMatchingChapter(norm, currentChapterTitle)) {
                  continue
                }

                // 如果未传章节名进行核验，且作者明确冲突，为安全起见跳过
                if (!currentChapterTitle && isAuthorConflict) {
                  continue
                }

                const sourceItem = {
                  sourceId: item.source || src.id,
                  sourceName: item.sourceName || src.name || item.source || src.id,
                  novelUrl: novelUrl,
                  title: item.title,
                  author: item.author || '',
                  authorConflict: Boolean(isAuthorConflict), // 标记作者有冲突/偏差
                  latestChapter: norm[norm.length - 1]?.title || item.latestChapterTitle || item.latestChapter || '',
                  chapterCount: norm.length
                }
                foundSources.push(sourceItem)
                if (typeof onSourceFound === 'function') {
                  try { onSourceFound(sourceItem) } catch (_) {}
                }
              } else {
                recordSourceHealth(src.id, false)
              }
            } catch (_) {
              // 探活失败说明是死链、假源或无法解析章节的无效源，坚决不向前端展示
              recordSourceHealth(src.id, false)
            }
          }
        }
      } catch (_) {
        // 静默跳过失败源并记录失败计数以降低后续调度优先级
        recordSourceHealth(src.id, false)
      }
    }

    // 3. 采用高吞吐并发池（36 并发控制），配合前 8 源极速专道与 15 个优质源快收敛
    const poolLimit = 36
    const running = []
    let isStopped = false

    const maxWaitPromise = new Promise(resolve => setTimeout(() => {
      isStopped = true
      resolve()
    }, 14000))

    const processPool = async () => {
      let srcIndex = 0
      for (const src of sortedSources) {
        // ⚡ 优质源快收敛阈值：已有 15 个无作者冲突且章节数充沛（>= 30 章）的高质量源时提前结束
        const highQualityCount = foundSources.filter(s => !s.authorConflict && s.chapterCount >= 30).length
        if (isStopped || foundSources.length >= 25 || highQualityCount >= 15) break

        const isExpress = srcIndex < 8
        srcIndex++

        const p = searchOne(src, isExpress).then(() => {
          const idx = running.indexOf(p)
          if (idx !== -1) running.splice(idx, 1)
        })
        running.push(p)
        if (running.length >= poolLimit) {
          await Promise.race(running)
        }
      }
      await Promise.allSettled(running)
    }

    await Promise.race([processPool(), maxWaitPromise])

    // 按作者一致性（无冲突优先）、作者完全匹配度与章节数降序排序
    foundSources.sort((a, b) => {
      // 1. 无作者冲突的源排在前面
      const aConflict = a.authorConflict ? 1 : 0
      const bConflict = b.authorConflict ? 1 : 0
      if (aConflict !== bConflict) return aConflict - bConflict

      // 2. 作者完全一致的排在作者缺省的前面
      const aAuthor = toSimplified((a.author || '').toLowerCase())
      const bAuthor = toSimplified((b.author || '').toLowerCase())
      const aAuthorMatch = cleanAuthor && aAuthor && (aAuthor.includes(cleanAuthor) || cleanAuthor.includes(aAuthor)) ? 1 : 0
      const bAuthorMatch = cleanAuthor && bAuthor && (bAuthor.includes(cleanAuthor) || cleanAuthor.includes(bAuthor)) ? 1 : 0
      if (aAuthorMatch !== bAuthorMatch) return bAuthorMatch - aAuthorMatch

      // 3. 章节总数多的排在前面
      return (b.chapterCount || 0) - (a.chapterCount || 0)
    })

    return {
      success: true,
      sources: foundSources
    }
  } catch (e) {
    return { success: false, error: '换源搜索失败: ' + e.message }
  }
}

/**
 * 中文数字转阿拉伯数字辅助
 */
function chineseToArabic(cn) {
  const map = { '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '百': 100, '千': 1000 }
  if (!cn) return null
  if (/^\d+$/.test(cn)) return parseInt(cn, 10)
  
  let total = 0
  let r = 0
  for (let i = 0; i < cn.length; i++) {
    const val = map[cn[i]]
    if (val === undefined) continue
    if (val >= 10) {
      if (r === 0) r = 1
      total += r * val
      r = 0
    } else {
      r = val
    }
  }
  total += r
  return total > 0 ? total : null
}

/**
 * 从章节标题中提取章节序号 (如 "第十七章 龙虎斗" -> 17, "第17章" -> 17, "17. 龙虎斗" -> 17)
 */
function extractChapterNumber(title) {
  if (!title) return null
  const m1 = title.match(/第\s*([0-9零一二两三四五六七八九十百千]+)\s*[章节回卷]/)
  if (m1) {
    const num = chineseToArabic(m1[1])
    if (num !== null) return num
  }
  const m2 = title.match(/(?:^|\s)([0-9]+)[\s.、_-]/)
  if (m2) return parseInt(m2[1], 10)
  
  return null
}

/**
 * 切换书源并智能对齐当前章节
 */
export async function switchBookSource(bookId, newSourceId, newNovelUrl, currentChapterTitle, currentChapterIndex = 0) {
  const book = getBookById(bookId)
  if (!book) return { success: false, error: '未找到书籍' }

  try {
    // 1. 优先命中换源预检阶段已缓存的目录（零网络延迟毫秒级秒切），未命中或过期时再从网络拉取
    const cacheKey = `${newSourceId}_${newNovelUrl}`
    const cachedEntry = verifiedChaptersCache.get(cacheKey)
    let newChapters = null
    if (
      cachedEntry &&
      Array.isArray(cachedEntry.chapters) &&
      cachedEntry.chapters.length > 0 &&
      (Date.now() - cachedEntry.timestamp) < VERIFIED_TOC_TTL_MS
    ) {
      newChapters = cachedEntry.chapters
    } else {
      const rawNewChapters = await getNovelChapters(newNovelUrl, newSourceId)
      newChapters = normalizeChapterList(rawNewChapters)
    }

    if (!newChapters || newChapters.length === 0) {
      return { success: false, error: '新书源无法解析出章节目录' }
    }

    const formattedChapters = newChapters.map((ch, idx) => ({
      index: idx,
      title: ch.title,
      url: ch.url
    }))

    // 2. 彻底清理旧书源章节正文缓存并保存新目录
    clearBookOfflineCache(bookId)
    const cacheDir = getNovelCacheDir(bookId)
    const indexFile = join(cacheDir, 'chapters_index.json')
    try {
      writeFileSync(indexFile, JSON.stringify(formattedChapters, null, 2), 'utf-8')
    } catch (_) {}

    // 3. 智能多级对齐当前章节（标题对齐 > 章节号对齐 > 换源前位置保底）
    const safeFallbackIdx = Math.min(
      Math.max(0, parseInt(currentChapterIndex, 10) || 0),
      formattedChapters.length - 1
    )
    let alignedIndex = safeFallbackIdx

    if (currentChapterTitle) {
      const cleanCurrent = currentChapterTitle.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
      const currNum = extractChapterNumber(currentChapterTitle)
      const currentSubTitle = currentChapterTitle.replace(/[第\s0-9零一二两三四五六七八九十百千章节回卷.、:：_-]/g, '').trim()

      let bestMatchIdx = -1
      let bestScore = 0

      formattedChapters.forEach((ch, idx) => {
        const cleanTarget = ch.title.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
        const targetNum = extractChapterNumber(ch.title)
        const targetSubTitle = ch.title.replace(/[第\s0-9零一二两三四五六七八九十百千章节回卷.、:：_-]/g, '').trim()

        let score = 0
        // 规则 1：完全一致（100 分）
        if (cleanTarget === cleanCurrent && cleanTarget.length > 0) {
          score = 100
        }
        // 规则 2：章节号一致且副标题核心词匹配（95 分）
        else if (currNum !== null && targetNum !== null && currNum === targetNum && currentSubTitle && targetSubTitle.includes(currentSubTitle)) {
          score = 95
        }
        // 规则 3：章节号一致（90 分）
        else if (currNum !== null && targetNum !== null && currNum === targetNum) {
          score = 90
        }
        // 规则 4：副标题核心词完全重合（80 分）
        else if (currentSubTitle.length >= 2 && targetSubTitle.includes(currentSubTitle)) {
          score = 80
        }
        // 规则 5：相互包含（60 分）
        else if (cleanTarget.includes(cleanCurrent) || cleanCurrent.includes(cleanTarget)) {
          score = 60
        }

        if (score > bestScore) {
          bestScore = score
          bestMatchIdx = idx
        }
      })

      if (bestMatchIdx !== -1 && bestScore >= 60) {
        alignedIndex = bestMatchIdx
      }
    }

    // 4. 更新数据库配置
    const allSources = getAllSourcesInfo()
    const foundSource = allSources.find(s => s.id === newSourceId)
    updateBook(bookId, {
      novelSourceId: newSourceId,
      sourceName: foundSource?.name || newSourceId,
      novelUrl: newNovelUrl,
      totalChapters: formattedChapters.length,
      latestChapter: formattedChapters[formattedChapters.length - 1]?.title || ''
    })

    return {
      success: true,
      alignedIndex,
      alignedTitle: formattedChapters[alignedIndex]?.title,
      totalChapters: formattedChapters.length
    }
  } catch (e) {
    return { success: false, error: '切换书源异常: ' + e.message }
  }
}

/**
 * 检查单本书籍是否有新章节并同步未读红点
 */
export async function checkBookUpdate(bookId) {
  try {
    const book = getBookById(bookId)
    if (!book) return { hasUpdate: false, error: '未找到该书籍' }
    if (!book.novelUrl || !book.novelSourceId) {
      return { hasUpdate: false, message: '此书非在线连载小说或缺少来源配置' }
    }

    const rawOnline = await getNovelChapters(book.novelUrl, book.novelSourceId)
    const onlineChapters = normalizeChapterList(rawOnline)
    if (!onlineChapters || onlineChapters.length === 0) {
      return { hasUpdate: false, error: '获取远端章节列表失败' }
    }

    const localCount = book.totalChapters || 0
    const totalCount = onlineChapters.length

    if (totalCount > localCount) {
      const newChapters = onlineChapters.slice(localCount)
      const latestTitle = onlineChapters[totalCount - 1]?.title || ''

      // 仅更新红点未读数与最新章节提示，保留 totalChapters 为本地实际已有章节数
      updateBook(book.id, {
        hasUpdate: true,
        unreadCount: newChapters.length,
        latestChapter: latestTitle,
        remoteTotalChapters: totalCount
      })

      return {
        bookId: book.id,
        title: book.title,
        hasUpdate: true,
        localCount,
        totalCount,
        newCount: newChapters.length,
        latestChapterTitle: latestTitle,
        newChapters
      }
    }

    return {
      bookId: book.id,
      title: book.title,
      hasUpdate: false,
      localCount,
      totalCount,
      message: '已是最新章节'
    }
  } catch (e) {
    return { hasUpdate: false, error: e.message }
  }
}

/**
 * 检查书架上所有连载小说的更新（全量批量巡检）
 */
export async function checkAllBooksUpdate() {
  const books = getAllBooks()
  const serialBooks = books.filter(b => b.novelUrl && b.novelSourceId)
  const results = []

  for (const book of serialBooks) {
    try {
      const res = await checkBookUpdate(book.id)
      if (res.hasUpdate) {
        results.push(res)
      }
    } catch (_) {}
  }

  return results
}

/**
 * 读者读完最新章节，消除红点未读标记
 */
export function markBookUpdateRead(bookId) {
  try {
    updateBook(bookId, {
      hasUpdate: false,
      unreadCount: 0
    })
    return { success: true }
  } catch (e) {
    return { success: false, error: e.message }
  }
}

/**
 * 增量下载追更（保留旧功能兼容）
 */
export async function performIncrementalUpdate(bookId, onProgress) {
  const book = getBookById(bookId)
  if (!book) return { success: false, error: '未找到书籍' }
  if (book.format === 'ONLINE') {
    // 在线格式只需要同步目录即可
    const chRes = await getOrFetchBookChapters(bookId, true)
    markBookUpdateRead(bookId)
    return { success: true, newCount: chRes.chapters?.length || 0 }
  }

  // 离线 TXT / EPUB 的追加逻辑
  if (!book.filePath || !existsSync(book.filePath)) {
    return { success: false, error: '本地书籍文件不存在' }
  }

  const checkRes = await checkBookUpdate(bookId)
  if (!checkRes.hasUpdate || !checkRes.newChapters || checkRes.newChapters.length === 0) {
    return { success: true, newCount: 0, message: '暂无更新' }
  }

  const newChapters = checkRes.newChapters
  const fetchedChapters = []

  const CONCURRENCY = 3
  for (let i = 0; i < newChapters.length; i += CONCURRENCY) {
    const chunk = newChapters.slice(i, i + CONCURRENCY)
    const chunkResults = await Promise.all(
      chunk.map(async (ch) => {
        try {
          const content = await getChapterContent(ch.url, book.novelSourceId, ch.title)
          return {
            title: ch.title,
            content: content || '本章内容获取失败，请稍后刷新。'
          }
        } catch (e) {
          return {
            title: ch.title,
            content: '本章加载异常: ' + e.message
          }
        }
      })
    )

    fetchedChapters.push(...chunkResults)
    onProgress?.({
      done: fetchedChapters.length,
      total: newChapters.length,
      currentTitle: chunk[chunk.length - 1]?.title
    })
  }

  const format = (book.format || '').toUpperCase()
  if (format === 'TXT') {
    const appendText = '\n\n' + fetchedChapters
      .map(c => `### ${c.title}\n\n${c.content}`)
      .join('\n\n\n')
    appendFileSync(book.filePath, appendText, 'utf-8')
  } else if (format === 'EPUB') {
    try {
      // 检查原 EPUB 文件是否存在
      if (!existsSync(book.filePath)) {
        return { success: false, error: '原 EPUB 电子书文件不存在，无法追加新章' }
      }
      // 对于已封装的编译二进制 EPUB，如需追更，安全模式：将追更新章追加记录至TXT附属，或使用在线追更模式
      // 避免单对象传参引发 TypeError 以及覆盖全书引发数据灾难
      const novelInfo = {
        title: book.title,
        author: book.author || '网络作家',
        cover: book.cover || null,
        description: book.description || ''
      }
      // 仅在明确支持或全量章节具备时调用正确签名的 buildEpub(novelInfo, chapters, outputPath)
      // 若目前仅有增量章节，为保全全书安全，明确返回友好提示，绝不强制覆盖已有整本书
      return {
        success: false,
        error: '本地已封装 EPUB 暂不支持单向二进制热补丁追加；建议使用「在线追书」模式阅读最新章节，或重新全本下载为 EPUB。'
      }
    } catch (epubErr) {
      return { success: false, error: 'EPUB 追更合成异常: ' + epubErr.message }
    }
  }

  const newSize = existsSync(book.filePath) ? statSync(book.filePath).size : book.fileSize
  const newTotal = (book.totalChapters || 0) + fetchedChapters.length

  updateBook(bookId, {
    totalChapters: newTotal,
    hasUpdate: false,
    unreadCount: 0,
    latestChapter: checkRes.latestChapterTitle,
    latestChapterTitle: checkRes.latestChapterTitle,
    fileSize: newSize,
    lastUpdatedAt: new Date().toISOString()
  })

  return {
    success: true,
    newCount: fetchedChapters.length,
    totalChapters: newTotal,
    latestChapterTitle: checkRes.latestChapterTitle
  }
}
