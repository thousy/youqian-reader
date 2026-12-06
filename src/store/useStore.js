import { create } from 'zustand'

export const useStore = create((set, get) => ({
  // ===== 书库状态 =====
  books: [],
  filteredBooks: [],
  categories: [],
  selectedCategoryId: 'all',
  searchQuery: '',
  filterFormat: 'all',
  viewMode: 'grid', // 'grid' | 'list'
  isLoading: false,

  // ===== 当前阅读 =====
  currentBook: null,
  currentView: 'library', // 'library' | 'reader' | 'novelSearch'
  novelSearchKeyword: '', // 跨视图传递的在线找书关键词
  novelSelectedSourceIds: null, // 在线找书会话级书源勾选（null 表示默认全选，重启软件重置）
  readingProgress: null,
  bookmarks: [],
  annotations: [],
  vocabulary: [],
  allVocabulary: [],
  vocabularyScope: 'all', // 'all' (全量生词库) | 'book' (本书生词)
  showToc: false,
  showBookmarks: false,
  showAnnotations: false,
  showVocabulary: false,
  showSearch: false,
  showTts: false,
  showSettings: false,
  showGlobalSettings: false,
  showReaderSettings: false,

  // ===== 阅读设置 =====
  settings: {
    fontSize: 18,
    fontFamily: 'Noto Serif SC',
    theme: 'dark',
    lineHeight: 1.8,
    globalTheme: 'dark',
    layoutMode: 'horizontal', // 'horizontal' | 'vertical'
    annotationThickness: 2.5, // 默认 2.5px，可调 1.0px ~ 5.0px
    chineseConversion: 'none', // 'none' (保持原文) | 't2s' (繁体转简体) | 's2t' (简体转繁体)
    pageProgressMode: 'chapter' // 'chapter' (只显示当前章节页码，极速省电) | 'book' (显示全书所有页面，后台测算)
  },

  // ===== Toast 通知 =====
  toast: null,

  // ===== 确认对话框 =====
  confirm: null,

  // ===== 书库操作 =====
  setBooks: (books) => {
    set({ books })
    get().applyFilter()
  },

  applyFilter: () => {
    const { books, searchQuery, filterFormat, selectedCategoryId } = get()
    let filtered = [...books]
    if (filterFormat !== 'all') {
      filtered = filtered.filter(b => b.format === filterFormat)
    }
    if (selectedCategoryId === 'online') {
      // 像阅读3.0一样：在线追更书籍
      filtered = filtered.filter(b => b.format === 'ONLINE' || (b.novelUrl && b.novelSourceId))
    } else if (selectedCategoryId === 'local') {
      // 像阅读3.0一样：本地导入书籍
      filtered = filtered.filter(b => b.format !== 'ONLINE' && (!b.novelUrl || !b.novelSourceId))
    } else if (selectedCategoryId === 'uncategorized') {
      filtered = filtered.filter(b => !b.categoryId)
    } else if (selectedCategoryId !== 'all') {
      filtered = filtered.filter(b => b.categoryId === selectedCategoryId)
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase()
      filtered = filtered.filter(b =>
        b.title?.toLowerCase().includes(q) ||
        b.author?.toLowerCase().includes(q)
      )
    }
    // 按最后阅读时间或添加时间降序
    filtered.sort((a, b) => {
      const ta = new Date(a.lastReadAt || a.addedAt).getTime()
      const tb = new Date(b.lastReadAt || b.addedAt).getTime()
      return tb - ta
    })
    set({ filteredBooks: filtered })
  },

  setSearchQuery: (q) => {
    set({ searchQuery: q })
    get().applyFilter()
  },

  setFilterFormat: (f) => {
    set({ filterFormat: f })
    get().applyFilter()
  },

  setViewMode: (mode) => set({ viewMode: mode }),
  setIsLoading: (v) => set({ isLoading: v }),

  // ===== 阅读操作 =====
  openBook: (book) => {
    const params = new URLSearchParams(window.location.search)
    const isReaderWindow = params.get('windowType') === 'reader'
    const isFileReaderWindow = params.get('windowType') === 'file-reader'

    if (!isReaderWindow && !isFileReaderWindow) {
      window.api?.openBookWindow(book.id)
      return
    }

    set({ currentBook: book, currentView: 'reader', showToc: false, showBookmarks: false, showSettings: false })
    window.api?.setLastOpenedBook(book.id)
  },

  // ===== 在线找书状态动作 =====
  setNovelSearchKeyword: (novelSearchKeyword) => set({ novelSearchKeyword }),
  setNovelSelectedSourceIds: (novelSelectedSourceIds) => set({ novelSelectedSourceIds }),

  // ===== 文件关联：通过文件路径直接打开（临时阅读，无 bookId）=====
  openBookByPath: (filePath) => {
    const ext = filePath.split('.').pop().toUpperCase()
    const fileName = filePath.split(/[\\/]/).pop().replace(/\.[^.]+$/, '')
    const tempBook = {
      id: null,
      filePath,
      format: ext,
      title: fileName,
      author: '未知',
      cover: null,
      _isTemp: true // 标记为临时书籍（未入库）
    }
    set({ currentBook: tempBook, currentView: 'reader', showToc: false, showBookmarks: false, showSettings: false })
  },

  closeBook: () => {
    const params = new URLSearchParams(window.location.search)
    const isReaderWindow = params.get('windowType') === 'reader'
    const isFileReaderWindow = params.get('windowType') === 'file-reader'
    
    if (isReaderWindow || isFileReaderWindow) {
      window.api?.close()
      return
    }
    
    try { document.documentElement.removeAttribute('data-theme') } catch (_) {}
    set({ currentBook: null, currentView: 'library', readingProgress: null, bookmarks: [], annotations: [], vocabulary: [], showVocabulary: false, showTts: false })
  },

  setCurrentView: (view) => {
    if (view !== 'reader') {
      try { document.documentElement.removeAttribute('data-theme') } catch (_) {}
    }
    set({ currentView: view })
  },


  setReadingProgress: (progress) => set({ readingProgress: progress }),

  setBookmarks: (bookmarks) => set({ bookmarks }),

  addBookmarkToStore: (bookmark) => {
    set(s => ({ bookmarks: [...s.bookmarks, bookmark] }))
  },

  removeBookmarkFromStore: (id) => {
    set(s => ({ bookmarks: s.bookmarks.filter(b => b.id !== id) }))
  },

  // ===== 划线高亮与笔记 (Annotations) =====
  setAnnotations: (annotations) => set({ annotations }),

  addAnnotationToStore: (annotation) => {
    set(s => ({ annotations: [...s.annotations, annotation] }))
  },

  updateAnnotationInStore: (id, updates) => {
    set(s => ({
      annotations: s.annotations.map(a => a.id === id ? { ...a, ...updates } : a)
    }))
  },

  removeAnnotationFromStore: (id) => {
    set(s => ({ annotations: s.annotations.filter(a => a.id !== id) }))
  },

  // ===== 生词本 (Vocabulary) =====
  setVocabulary: (vocabulary) => set({ vocabulary }),
  setAllVocabulary: (allVocabulary) => set({ allVocabulary }),
  setVocabularyScope: (scope) => set({ vocabularyScope: scope }),

  loadAllVocabulary: async () => {
    try {
      const list = await window.api?.getAllVocabulary?.()
      if (Array.isArray(list)) {
        set({ allVocabulary: list })
      }
    } catch (_) {}
  },

  addVocabularyToStore: (wordItem) => {
    set(s => {
      const q = (wordItem.word || '').toLowerCase()
      const filteredBook = s.vocabulary.filter(w => (w.word || '').toLowerCase() !== q)
      const filteredAll = s.allVocabulary.filter(w => (w.word || '').toLowerCase() !== q)
      return {
        vocabulary: [wordItem, ...filteredBook],
        allVocabulary: [wordItem, ...filteredAll]
      }
    })
  },

  updateVocabularyInStore: (id, updates) => {
    set(s => ({
      vocabulary: s.vocabulary.map(w => w.id === id ? { ...w, ...updates } : w),
      allVocabulary: s.allVocabulary.map(w => w.id === id ? { ...w, ...updates } : w)
    }))
  },

  removeVocabularyFromStore: (id) => {
    set(s => ({
      vocabulary: s.vocabulary.filter(w => w.id !== id),
      allVocabulary: s.allVocabulary.filter(w => w.id !== id)
    }))
  },

  // ===== UI 状态 =====
  setShowToc: (v) => set({ showToc: v }),
  setShowBookmarks: (v) => set({ showBookmarks: v }),
  setShowAnnotations: (v) => set({ showAnnotations: v }),
  setShowVocabulary: (v) => set({ showVocabulary: v }),
  setShowSearch: (v) => set({ showSearch: v }),
  setShowTts: (v) => set({ showTts: v }),
  setShowSettings: (v) => set({ showSettings: v }),
  setShowGlobalSettings: (v) => set({ showGlobalSettings: v }),
  setShowReaderSettings: (v) => set({ showReaderSettings: v }),

  updateSettings: (s) => {
    set(prev => ({ settings: { ...prev.settings, ...s } }))
    window.api?.saveSettings({ ...get().settings, ...s })
  },

  // ===== Toast =====
  showToast: (message, type = 'info') => {
    set({ toast: { message, type, id: Date.now() } })
    setTimeout(() => set({ toast: null }), 3000)
  },

  // ===== Confirm =====
  showConfirm: (title, message, options = {}) => {
    return new Promise(resolve => {
      set({ confirm: { title, message, resolve, ...options } })
    })
  },
  closeConfirm: (result) => {
    const { confirm } = get()
    if (confirm?.resolve) confirm.resolve(result)
    set({ confirm: null })
  },

  // ===== 分类管理 =====
  setCategories: (categories) => set({ categories }),
  setSelectedCategoryId: (id) => {
    const prevId = get().selectedCategoryId
    if (prevId !== id) {
      // 切换分类时（如从本地书籍跳转到在线追书），重置格式筛选为“全部格式”，不沿用前一分类的筛选信息
      set({ selectedCategoryId: id, filterFormat: 'all' })
    } else {
      set({ selectedCategoryId: id })
    }
    get().applyFilter()
  },

  // ===== 全局书源检测与多选状态 (跨 View 切换持续驻留) =====
  batchTesting: false,
  _batchSeq: 0,
  activeBatchRunId: 0,
  testConcurrency: 30,
  batchProgress: { current: 0, total: 0, validCount: 0, connectOnlyCount: 0, invalidCount: 0, concurrency: 30 },
  selectedSourceIds: new Set(),
  invalidSourceIds: new Set(),
  connectOnlySourceIds: new Set(),
  sourceErrors: {}, // { [sourceId]: '失败原因描述或待核提示' }

  setBatchTesting: (v) => set(v ? { batchTesting: true } : { batchTesting: false, activeBatchRunId: 0 }),
  setTestConcurrency: (v) => set({ testConcurrency: Math.max(1, Math.min(60, parseInt(v) || 30)) }),
  setBatchProgress: (p, expectedRunId = null) => set(s => {
    if (expectedRunId !== null && s.activeBatchRunId !== expectedRunId) return s
    return { batchProgress: { ...s.batchProgress, ...p } }
  }),
  setSelectedSourceIds: (setOrFn, expectedRunId = null) => set(s => {
    if (expectedRunId !== null && s.activeBatchRunId !== expectedRunId) return s
    return {
      selectedSourceIds: typeof setOrFn === 'function' ? setOrFn(s.selectedSourceIds) : setOrFn
    }
  }),
  setInvalidSourceIds: (setOrFn, expectedRunId = null) => set(s => {
    if (expectedRunId !== null && s.activeBatchRunId !== expectedRunId) return s
    return {
      invalidSourceIds: typeof setOrFn === 'function' ? setOrFn(s.invalidSourceIds) : setOrFn
    }
  }),
  setConnectOnlySourceIds: (setOrFn, expectedRunId = null) => set(s => {
    if (expectedRunId !== null && s.activeBatchRunId !== expectedRunId) return s
    return {
      connectOnlySourceIds: typeof setOrFn === 'function' ? setOrFn(s.connectOnlySourceIds) : setOrFn
    }
  }),
  setSourceErrors: (mapOrFn, expectedRunId = null) => set(s => {
    if (expectedRunId !== null && s.activeBatchRunId !== expectedRunId) return s
    return {
      sourceErrors: typeof mapOrFn === 'function' ? mapOrFn(s.sourceErrors) : { ...s.sourceErrors, ...mapOrFn }
    }
  }),
  clearSourceErrors: () => set({ sourceErrors: {} }),
  beginBatchTest: (totalCount, concurrency) => {
    const state = get()
    if (state.batchTesting) return null
    const runId = (state._batchSeq || 0) + 1
    set({
      _batchSeq: runId,
      activeBatchRunId: runId,
      batchTesting: true,
      batchProgress: {
        current: 0,
        total: totalCount,
        validCount: 0,
        connectOnlyCount: 0,
        invalidCount: 0,
        concurrency
      }
    })
    return runId
  },
  stopBatchTest: (silent = false) => {
    const { activeBatchRunId, _batchSeq, batchTesting, batchProgress, showToast } = get()
    if (!batchTesting && !activeBatchRunId) return
    const runningId = activeBatchRunId
    const nextSeq = (_batchSeq || 0) + 1
    set({
      _batchSeq: nextSeq,
      activeBatchRunId: 0,
      batchTesting: false
    })
    try {
      const p = window.api?.novelCancelBatchTest?.(runningId || null)
      if (p && typeof p.catch === 'function') p.catch(() => {})
    } catch (_) {}
    try {
      const flushPromise = window.api?.novelFlushSourceCheckStatus?.()
      if (flushPromise && typeof flushPromise.catch === 'function') flushPromise.catch(() => {})
    } catch (_) {}
    if (silent !== true) {
      const invalidN = batchProgress?.invalidCount || 0
      const connectOnlyN = batchProgress?.connectOnlyCount || 0
      const connectOnlyHint = connectOnlyN > 0 ? `及 ${connectOnlyN} 个仅连通待核书源` : ''
      showToast?.(`已中断检测！已保留已检测出的 ${invalidN} 个失效书源${connectOnlyHint}。`, 'info')
    }
  },
  resetBatchTestState: () => {
    const state = get()
    if (state.batchTesting || state.activeBatchRunId) {
      state.stopBatchTest(true)
    }
    const latest = get()
    set({
      _batchSeq: (latest._batchSeq || 0) + 1,
      activeBatchRunId: 0,
      batchTesting: false,
      selectedSourceIds: new Set(),
      invalidSourceIds: new Set(),
      connectOnlySourceIds: new Set(),
      sourceErrors: {},
      batchProgress: {
        current: 0,
        total: 0,
        validCount: 0,
        connectOnlyCount: 0,
        invalidCount: 0,
        concurrency: latest.testConcurrency
      }
    })
    try {
      const p = window.api?.novelClearSourceCheckStatus?.()
      if (p && typeof p.catch === 'function') return p.catch(() => {})
      return p
    } catch (_) {}
  }
}))
