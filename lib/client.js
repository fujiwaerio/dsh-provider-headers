/**
 * Browser half of `@aoinyanko/dsh-provider-headers` for DeepSeek Harness 0.4.x Web UI.
 *
 * Follows DSH 0.4.x UI practices:
 * - Styled exclusively with `--dsw-alias-*` and `--dsw-radius-*` theme tokens (no literal colors).
 * - Never `require()`s internal Harness UI primitive packages.
 * - Registers two native surfaces:
 *   1. `settings.section` (`Provider Headers`): full template/rule editor & redacted wire capture viewer.
 *   2. `settings.models.provider-card` (`key: 'llm-pi-ai'`): inline template status & quick-binding
 *      dropdown directly inside every provider card on Settings -> Models.
 */
window.__ModuleLoader__.load({
  id: '@aoinyanko/dsh-provider-headers',
  factory(require) {
    const { createElement: h, useEffect, useState, useCallback, useMemo } = require('react')

    const NAMESPACE = 'provider-headers'
    const DIAGNOSTICS_URL = '/api/provider-headers/diagnostics'
    const QUICK_CODEX_VALUE = '__create_codex_compat__'

    function createEmptyRule(overrides = {}) {
      const rand = Math.random().toString(36).slice(2, 8)
      return {
        id: `rule-${rand}`,
        name: '新请求标头模板',
        enabled: true,
        match: {
          providers: [],
          baseUrlPattern: '',
          modelPattern: '',
          purposes: [],
        },
        profile: 'custom',
        transportHeaderPolicy: 'follow-profile',
        clean: [],
        set: {},
        dynamic: {
          sessionIdHeader: '',
          threadIdHeader: '',
          turnMetadataHeader: '',
        },
        transformModule: '',
        transportId: 'auto',
        ...overrides,
      }
    }

    function parseList(text) {
      return String(text || '')
        .split(/[\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    }

    function formatList(arr) {
      return Array.isArray(arr) ? arr.join(', ') : ''
    }

    function formatLines(arr) {
      return Array.isArray(arr) ? arr.join('\n') : ''
    }

    function parseLines(text) {
      return String(text || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
    }

    function formatHeadersDict(dict) {
      if (!dict || typeof dict !== 'object') return ''
      return Object.entries(dict)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n')
    }

    function parseHeadersDict(text) {
      const out = {}
      for (const rawLine of String(text || '').split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        const idx = line.indexOf(':')
        if (idx <= 0) continue
        const key = line.slice(0, idx).trim()
        const val = line.slice(idx + 1).trim()
        if (key) out[key] = val
      }
      return out
    }

    function normalizeConfig(val) {
      const src = val && typeof val === 'object' ? val : {}
      return {
        enabled: src.enabled !== false,
        capture: {
          enabled: Boolean(src.capture?.enabled),
          maxEntries: Number.isFinite(src.capture?.maxEntries) ? src.capture.maxEntries : 50,
        },
        rules: Array.isArray(src.rules) ? src.rules.map((r) => ({
          id: r?.id || `rule-${Math.random().toString(36).slice(2, 8)}`,
          name: r?.name || '',
          enabled: r?.enabled !== false,
          match: {
            providers: Array.isArray(r?.match?.providers) ? r.match.providers : [],
            baseUrlPattern: r?.match?.baseUrlPattern || '',
            modelPattern: r?.match?.modelPattern || '',
            purposes: Array.isArray(r?.match?.purposes) ? r.match.purposes : [],
          },
          profile: r?.profile === 'openai-codex-compat' ? 'openai-codex-compat' : 'custom',
          transportHeaderPolicy: ['follow-profile', 'clean-fetch-defaults', 'preserve'].includes(r?.transportHeaderPolicy)
            ? r.transportHeaderPolicy
            : 'follow-profile',
          clean: Array.isArray(r?.clean) ? r.clean : [],
          set: r?.set && typeof r.set === 'object' ? { ...r.set } : {},
          dynamic: {
            sessionIdHeader: r?.dynamic?.sessionIdHeader || '',
            threadIdHeader: r?.dynamic?.threadIdHeader || '',
            turnMetadataHeader: r?.dynamic?.turnMetadataHeader || '',
          },
          transformModule: r?.transformModule || '',
          transportId: r?.transportId || 'auto',
        })) : [],
      }
    }

    function Switch({ checked, disabled, label, onChange }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked,
        'aria-label': label,
        disabled,
        className: `dph-switch ${checked ? 'dph-switch-on' : ''}`,
        onClick: () => !disabled && onChange(!checked),
      }, h('span', { className: 'dph-switch-thumb' }))
    }

    function Chevron({ open }) {
      return h('svg', {
        width: 12,
        height: 12,
        viewBox: '0 0 12 12',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: `dph-chevron ${open ? 'dph-chevron-open' : ''}`,
        'aria-hidden': true,
      }, h('path', { d: 'M3 4.5L6 7.5L9 4.5' }))
    }

    /**
     * Inline provider-card strip rendered inside Settings -> Models for every `llm-pi-ai` provider.
     * Shows currently bound Provider Headers template(s) and allows 1-click binding/switching.
     */
    function ProviderCardBinding({ form, provider }) {
      const [snap, setSnap] = useState(() => form.getSnapshot())
      const [busy, setBusy] = useState(false)
      const [feedback, setFeedback] = useState('')

      useEffect(() => form.subscribe(() => setSnap(form.getSnapshot())), [form])

      const cfg = useMemo(() => normalizeConfig(snap.value), [snap.value])
      const providerId = provider?.provider || ''

      const directRules = useMemo(
        () => cfg.rules.filter((r) => r.match.providers.includes(providerId)),
        [cfg.rules, providerId],
      )
      const activeDirect = directRules.find((r) => r.enabled) || directRules[0] || null
      const urlMatchedRules = useMemo(
        () => cfg.rules.filter((r) => !r.match.providers.includes(providerId) && r.enabled && r.match.baseUrlPattern),
        [cfg.rules, providerId],
      )

      const selectedValue = activeDirect ? activeDirect.id : ''
      const isActive = Boolean(cfg.enabled && activeDirect && activeDirect.enabled)
      const canWrite = snap.writable !== false && !busy

      const handleSelect = async (nextRuleId) => {
        if (!providerId || !canWrite) return
        setBusy(true)
        setFeedback('')
        try {
          let nextRules = cfg.rules.map((r) => ({
            ...r,
            match: {
              ...r.match,
              providers: r.match.providers.filter((p) => p !== providerId),
            },
          }))

          if (nextRuleId === QUICK_CODEX_VALUE) {
            const existingCodex = nextRules.find((r) => r.profile === 'openai-codex-compat')
            if (existingCodex) {
              existingCodex.enabled = true
              existingCodex.match.providers = [...existingCodex.match.providers, providerId]
            } else {
              nextRules.push(createEmptyRule({
                id: `codex-compat-${Math.random().toString(36).slice(2, 6)}`,
                name: 'Codex 0.180 兼容模板',
                enabled: true,
                profile: 'openai-codex-compat',
                transportHeaderPolicy: 'follow-profile',
                transportId: 'auto',
                match: { providers: [providerId], baseUrlPattern: '', modelPattern: '', purposes: [] },
              }))
            }
          } else if (nextRuleId) {
            nextRules = nextRules.map((r) => (
              r.id === nextRuleId
                ? { ...r, enabled: true, match: { ...r.match, providers: [...r.match.providers, providerId] } }
                : r
            ))
          }

          const ok = await form.mutate([
            { op: 'set', path: ['enabled'], value: true },
            { op: 'set', path: ['rules'], value: nextRules },
          ])
          if (!ok) setFeedback('保存失败')
        } catch {
          setFeedback('保存失败')
        } finally {
          setBusy(false)
        }
      }

      if (!providerId) return null

      return h('div', { className: 'dph-inline-strip' },
        h('div', { className: 'dph-inline-left' },
          h('span', {
            className: `dph-dot ${isActive ? 'dph-dot-ok' : 'dph-dot-idle'}`,
            'aria-hidden': true,
          }),
          h('span', { className: 'dph-inline-label' }, '请求标头模板'),
          activeDirect && h('span', { className: 'dph-tag' },
            activeDirect.profile === 'openai-codex-compat' ? 'Codex 兼容' : '自定义'),
          !cfg.enabled && h('span', { className: 'dph-tag' }, '插件已暂停'),
        ),
        h('div', { className: 'dph-inline-right' },
          h('select', {
            className: 'dph-select dph-select-compact',
            value: selectedValue,
            disabled: !canWrite,
            'aria-label': '选择请求标头模板',
            onChange: (e) => void handleSelect(e.target.value),
          },
            h('option', { value: '' }, '未绑定（原生标头）'),
            ...cfg.rules.map((r) => h('option', { key: r.id, value: r.id },
              `${r.name || r.id}${r.profile === 'openai-codex-compat' ? ' · Codex 兼容' : ''}${r.enabled ? '' : '（已停用）'}`)),
            !cfg.rules.some((r) => r.profile === 'openai-codex-compat')
              && h('option', { value: QUICK_CODEX_VALUE }, '+ 新建并应用 Codex 兼容模板'),
          ),
          feedback && h('span', { className: 'dph-inline-err' }, feedback),
        ),
        urlMatchedRules.length > 0 && h('span', { className: 'dph-inline-note' },
          `另有 ${urlMatchedRules.length} 条按 Base URL 匹配的规则`),
      )
    }

    function RuleCard({ rule, transports, open, onToggleOpen, onChange, onDelete, onMoveUp, onMoveDown, isFirst, isLast }) {
      const [advancedOpen, setAdvancedOpen] = useState(
        Boolean(rule.dynamic.sessionIdHeader || rule.dynamic.threadIdHeader || rule.dynamic.turnMetadataHeader || rule.transformModule),
      )
      const [cleanText, setCleanText] = useState(() => formatLines(rule.clean))
      const [setText, setSetText] = useState(() => formatHeadersDict(rule.set))
      const [providersText, setProvidersText] = useState(() => formatList(rule.match.providers))

      useEffect(() => { setProvidersText(formatList(rule.match.providers)) }, [rule.match.providers])
      useEffect(() => { setCleanText(formatLines(rule.clean)) }, [rule.clean])
      useEffect(() => { setSetText(formatHeadersDict(rule.set)) }, [rule.set])

      const update = (patch) => onChange({ ...rule, ...patch })
      const updateMatch = (patch) => update({ match: { ...rule.match, ...patch } })
      const updateDynamic = (patch) => update({ dynamic: { ...rule.dynamic, ...patch } })

      const summaryParts = [
        rule.match.providers.length ? rule.match.providers.join(', ') : '',
        rule.match.baseUrlPattern ? `URL: ${rule.match.baseUrlPattern}` : '',
        rule.match.modelPattern ? `Model: ${rule.match.modelPattern}` : '',
      ].filter(Boolean)

      return h('li', { className: `dph-row-card ${open ? 'dph-row-card-open' : ''}` },
        h('div', { className: 'dph-row-head' },
          h('span', { className: 'dph-row-identity' },
            h('span', { className: 'dph-row-name' }, rule.name || rule.id),
            open && h('span', { className: 'dph-row-route' }, rule.id),
            h('span', { className: 'dph-tag' }, rule.profile === 'openai-codex-compat' ? 'Codex 兼容' : '自定义'),
            h('span', {
              className: `dph-dot ${rule.enabled && summaryParts.length ? 'dph-dot-ok' : 'dph-dot-idle'}`,
              title: rule.enabled ? '已启用' : '已停用',
              'aria-hidden': true,
            }),
            !open && h('span', { className: 'dph-row-summary' },
              summaryParts.length ? summaryParts.join(' · ') : '未绑定供应商'),
          ),
          h('div', { className: 'dph-row-actions' },
            open && h('button', { type: 'button', className: 'dph-btn-secondary', disabled: isFirst, onClick: onMoveUp, title: '上移' }, '↑'),
            open && h('button', { type: 'button', className: 'dph-btn-secondary', disabled: isLast, onClick: onMoveDown, title: '下移' }, '↓'),
            h('button', { type: 'button', className: 'dph-btn-secondary', onClick: onToggleOpen }, open ? '收起' : '编辑'),
            h('button', { type: 'button', className: 'dph-btn-danger', onClick: onDelete }, '删除'),
          ),
        ),
        open && h('div', { className: 'dph-editor-body' },
          h('div', { className: 'dph-switch-row' },
            h('span', { className: 'dph-field-label' }, '启用此模板规则'),
            h(Switch, { checked: rule.enabled, label: '启用此模板规则', onChange: (v) => update({ enabled: v }) }),
          ),
          h('div', { className: 'dph-grid' },
            h('label', { className: 'dph-field' },
              h('span', { className: 'dph-field-label' }, '模板名称'),
              h('input', {
                className: 'dph-input',
                value: rule.name,
                placeholder: '例如：Codex 0.180 兼容模板',
                onChange: (e) => update({ name: e.target.value }),
              }),
            ),
            h('label', { className: 'dph-field' },
              h('span', { className: 'dph-field-label' }, '客户端行为 Profile'),
              h('select', {
                className: 'dph-select',
                value: rule.profile,
                onChange: (e) => update({ profile: e.target.value }),
              },
                h('option', { value: 'custom' }, '自定义管线 (custom)'),
                h('option', { value: 'openai-codex-compat' }, 'Codex 兼容 (openai-codex-compat)'),
              ),
            ),
            h('label', { className: 'dph-field' },
              h('span', { className: 'dph-field-label' }, '绑定的供应商路由 ID（逗号分隔）'),
              h('input', {
                className: 'dph-input',
                value: providersText,
                placeholder: '例如：custom-keyruo, custom-aistar',
                onChange: (e) => {
                  setProvidersText(e.target.value)
                  updateMatch({ providers: parseList(e.target.value) })
                },
              }),
            ),
            h('label', { className: 'dph-field' },
              h('span', { className: 'dph-field-label' }, '传输层默认标头策略'),
              h('select', {
                className: 'dph-select',
                value: rule.transportHeaderPolicy || 'follow-profile',
                onChange: (e) => update({ transportHeaderPolicy: e.target.value }),
              },
                h('option', { value: 'follow-profile' }, '跟随 ClientProfile（推荐）'),
                h('option', { value: 'clean-fetch-defaults' }, '清除 undici 默认标头'),
                h('option', { value: 'preserve' }, '保留 Node fetch 默认标头'),
              ),
            ),
            h('label', { className: 'dph-field' },
              h('span', { className: 'dph-field-label' }, 'Transport（预留 TLS / 代理扩展点）'),
              h('select', {
                className: 'dph-select',
                value: rule.transportId || 'auto',
                onChange: (e) => update({ transportId: e.target.value }),
              },
                ...(transports.length ? transports : [
                  { id: 'auto', description: '跟随策略自动选择' },
                  { id: 'default', description: '原生 Node.js fetch' },
                  { id: 'node-http', description: '原生 node:http/https（无浏览器默认头）' },
                ]).map((t) => h('option', { key: t.id, value: t.id },
                  t.description ? `${t.id} — ${t.description}` : t.id)),
              ),
            ),
            h('label', { className: 'dph-field' },
              h('span', { className: 'dph-field-label' }, 'Base URL 过滤（可选，子串或 /regex/）'),
              h('input', {
                className: 'dph-input',
                value: rule.match.baseUrlPattern,
                placeholder: '留空则按供应商 ID 匹配',
                onChange: (e) => updateMatch({ baseUrlPattern: e.target.value }),
              }),
            ),
          ),

          h('div', { className: 'dph-grid' },
            h('label', { className: 'dph-field' },
              h('span', { className: 'dph-field-label' }, '清洗标头 Clean（每行一条，支持 * 或 /regex/）'),
              h('textarea', {
                className: 'dph-textarea',
                rows: 3,
                spellCheck: false,
                value: cleanText,
                placeholder: 'x-stainless-*\nx-custom-leak',
                onChange: (e) => {
                  setCleanText(e.target.value)
                  update({ clean: parseLines(e.target.value) })
                },
              }),
            ),
            h('label', { className: 'dph-field' },
              h('span', { className: 'dph-field-label' }, '增改标头 Set（Key: Value，支持 {{sessionUuid}} / {{turnId}} 等）'),
              h('textarea', {
                className: 'dph-textarea',
                rows: 3,
                spellCheck: false,
                value: setText,
                placeholder: 'x-custom-trace: {{requestId}}',
                onChange: (e) => {
                  setSetText(e.target.value)
                  update({ set: parseHeadersDict(e.target.value) })
                },
              }),
            ),
          ),

          h('div', { className: 'dph-fold' },
            h('button', {
              type: 'button',
              className: 'dph-fold-toggle',
              'aria-expanded': advancedOpen,
              onClick: () => setAdvancedOpen(!advancedOpen),
            }, '高级设置', h(Chevron, { open: advancedOpen })),
            advancedOpen && h('div', { className: 'dph-grid dph-fold-body' },
              h('label', { className: 'dph-field' },
                h('span', { className: 'dph-field-label' }, 'Model 过滤（可选，子串或 /regex/）'),
                h('input', {
                  className: 'dph-input',
                  value: rule.match.modelPattern,
                  placeholder: '例如：gpt-6',
                  onChange: (e) => updateMatch({ modelPattern: e.target.value }),
                }),
              ),
              h('label', { className: 'dph-field' },
                h('span', { className: 'dph-field-label' }, 'Session ID 标头名'),
                h('input', {
                  className: 'dph-input',
                  value: rule.dynamic.sessionIdHeader,
                  placeholder: '例如：session-id',
                  onChange: (e) => updateDynamic({ sessionIdHeader: e.target.value }),
                }),
              ),
              h('label', { className: 'dph-field' },
                h('span', { className: 'dph-field-label' }, 'Thread ID 标头名'),
                h('input', {
                  className: 'dph-input',
                  value: rule.dynamic.threadIdHeader,
                  placeholder: '例如：thread-id',
                  onChange: (e) => updateDynamic({ threadIdHeader: e.target.value }),
                }),
              ),
              h('label', { className: 'dph-field' },
                h('span', { className: 'dph-field-label' }, 'Turn Metadata JSON 标头名'),
                h('input', {
                  className: 'dph-input',
                  value: rule.dynamic.turnMetadataHeader,
                  placeholder: '例如：x-codex-turn-metadata',
                  onChange: (e) => updateDynamic({ turnMetadataHeader: e.target.value }),
                }),
              ),
              h('label', { className: 'dph-field' },
                h('span', { className: 'dph-field-label' }, '自定义 Transform（已注册 ID 或本地 .mjs 路径）'),
                h('input', {
                  className: 'dph-input',
                  value: rule.transformModule,
                  placeholder: '例如：/home/aoineko/custom-transform.mjs',
                  onChange: (e) => update({ transformModule: e.target.value }),
                }),
              ),
            ),
          ),
        ),
      )
    }

    function ProviderHeadersSection({ form }) {
      const [snap, setSnap] = useState(() => form.getSnapshot())
      const [draft, setDraft] = useState(() => normalizeConfig(form.getSnapshot().value))
      const [openId, setOpenId] = useState(null)
      const [dirty, setDirty] = useState(false)
      const [saving, setSaving] = useState(false)
      const [status, setStatus] = useState(null)
      const [transports, setTransports] = useState([])
      const [captures, setCaptures] = useState([])
      const [capturesOpen, setCapturesOpen] = useState(false)

      useEffect(() => form.subscribe(() => {
        const next = form.getSnapshot()
        setSnap(next)
        setDirty((isDirty) => {
          if (!isDirty) setDraft(normalizeConfig(next.value))
          return isDirty
        })
      }), [form])

      const loadDiagnostics = useCallback(async () => {
        try {
          const res = await fetch(DIAGNOSTICS_URL, { credentials: 'same-origin' })
          if (!res.ok) return
          const data = await res.json()
          if (Array.isArray(data.transports)) setTransports(data.transports)
          if (Array.isArray(data.captures)) setCaptures(data.captures)
        } catch {
          // Non-fatal
        }
      }, [])

      useEffect(() => { void loadDiagnostics() }, [loadDiagnostics])

      const editDraft = (updater) => {
        setDraft((prev) => updater(prev))
        setDirty(true)
        setStatus(null)
      }

      const save = async () => {
        setSaving(true)
        setStatus(null)
        try {
          const ok = await form.mutate([
            { op: 'set', path: ['enabled'], value: draft.enabled },
            { op: 'set', path: ['capture'], value: draft.capture },
            { op: 'set', path: ['rules'], value: draft.rules },
          ])
          if (ok) {
            setDirty(false)
            setStatus({ kind: 'ok', text: '已保存并即时生效' })
          } else {
            setStatus({ kind: 'err', text: '保存未通过校验，请检查字段后重试' })
          }
        } catch (err) {
          setStatus({ kind: 'err', text: `保存失败：${err?.message ?? err}` })
        } finally {
          setSaving(false)
        }
      }

      const reset = () => {
        setDraft(normalizeConfig(snap.value))
        setDirty(false)
        setStatus(null)
      }

      const addRule = (presetProfile = 'custom') => {
        const rule = presetProfile === 'openai-codex-compat'
          ? createEmptyRule({ name: 'Codex 0.180 兼容模板', profile: 'openai-codex-compat' })
          : createEmptyRule()
        editDraft((d) => ({ ...d, rules: [...d.rules, rule] }))
        setOpenId(rule.id)
      }

      const clearCaptures = async () => {
        await fetch(DIAGNOSTICS_URL, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {})
        setCaptures([])
      }

      return h('div', { className: 'dph-section' },
        h('div', { className: 'dph-row-card' },
          h('div', { className: 'dph-switch-row' },
            h('div', null,
              h('div', { className: 'dph-row-name' }, '启用 Provider Headers'),
              h('p', { className: 'dph-hint' }, '按供应商自定义推理出站 HTTP 标头（新增 / 清洗 / 持久化动态改写），也可在「模型」页卡片中直接绑定模板。'),
            ),
            h(Switch, {
              checked: draft.enabled,
              label: '启用 Provider Headers',
              onChange: (v) => editDraft((d) => ({ ...d, enabled: v })),
            }),
          ),
          h('div', { className: 'dph-divider' }),
          h('div', { className: 'dph-switch-row' },
            h('div', null,
              h('div', { className: 'dph-row-name' }, '记录脱敏出站标头快照'),
              h('p', { className: 'dph-hint' }, '在内存中保留最近的脱敏请求前后对比，用于核验无泄露。'),
            ),
            h(Switch, {
              checked: draft.capture.enabled,
              label: '记录脱敏出站标头快照',
              onChange: (v) => editDraft((d) => ({ ...d, capture: { ...d.capture, enabled: v } })),
            }),
          ),
        ),

        h('div', { className: 'dph-list-header' },
          h('span', { className: 'dph-field-label' }, `标头模板与规则（${draft.rules.length}）`),
          h('div', { className: 'dph-inline-actions' },
            h('button', { type: 'button', className: 'dph-btn-secondary dph-btn-compact', onClick: () => addRule('openai-codex-compat') }, '+ Codex 兼容模板'),
            h('button', { type: 'button', className: 'dph-btn-secondary dph-btn-compact', onClick: () => addRule('custom') }, '+ 自定义模板'),
          ),
        ),

        draft.rules.length === 0
          ? h('div', { className: 'dph-row-card' },
            h('p', { className: 'dph-hint' }, '尚未配置模板。点击上方「+ Codex 兼容模板」或「+ 自定义模板」新建，之后即可在「模型」设置页为各供应商一键绑定。'))
          : h('ul', { className: 'dph-list' },
            draft.rules.map((rule, idx) => h(RuleCard, {
              key: rule.id,
              rule,
              transports,
              open: openId === rule.id,
              isFirst: idx === 0,
              isLast: idx === draft.rules.length - 1,
              onToggleOpen: () => setOpenId(openId === rule.id ? null : rule.id),
              onChange: (nextRule) => editDraft((d) => ({
                ...d,
                rules: d.rules.map((r, i) => (i === idx ? nextRule : r)),
              })),
              onDelete: () => {
                if (openId === rule.id) setOpenId(null)
                editDraft((d) => ({ ...d, rules: d.rules.filter((_, i) => i !== idx) }))
              },
              onMoveUp: () => idx > 0 && editDraft((d) => {
                const copy = [...d.rules]
                ;[copy[idx - 1], copy[idx]] = [copy[idx], copy[idx - 1]]
                return { ...d, rules: copy }
              }),
              onMoveDown: () => idx < draft.rules.length - 1 && editDraft((d) => {
                const copy = [...d.rules]
                ;[copy[idx], copy[idx + 1]] = [copy[idx + 1], copy[idx]]
                return { ...d, rules: copy }
              }),
            })),
          ),

        h('div', { className: 'dph-row-card' },
          h('div', { className: 'dph-row-head' },
            h('button', {
              type: 'button',
              className: 'dph-fold-toggle',
              'aria-expanded': capturesOpen,
              onClick: () => {
                const next = !capturesOpen
                setCapturesOpen(next)
                if (next) void loadDiagnostics()
              },
            }, `出站标头诊断快照（${captures.length}）`, h(Chevron, { open: capturesOpen })),
            h('div', { className: 'dph-row-actions' },
              h('button', { type: 'button', className: 'dph-btn-secondary', onClick: loadDiagnostics }, '刷新'),
              h('button', { type: 'button', className: 'dph-btn-danger', onClick: clearCaptures, disabled: captures.length === 0 }, '清空'),
            ),
          ),
          capturesOpen && (captures.length === 0
            ? h('p', { className: 'dph-hint' }, '暂无记录。开启上方「记录脱敏出站标头快照」并发起一次对话即可在此查看。')
            : h('div', { className: 'dph-captures' },
              captures.map((cap) => h('details', { key: cap.id, className: 'dph-capture-item' },
                h('summary', { className: 'dph-capture-head' },
                  h('span', { className: 'dph-row-name' }, `${cap.provider} / ${cap.model}`),
                  h('span', { className: 'dph-tag' }, cap.transportId),
                  h('span', { className: 'dph-row-summary' }, `${cap.method} ${cap.url}`),
                ),
                h('div', { className: 'dph-grid dph-capture-body' },
                  h('div', null,
                    h('div', { className: 'dph-field-label' }, '修改前（SDK 组装后）'),
                    h('pre', { className: 'dph-pre' }, JSON.stringify(cap.headersBefore, null, 2)),
                  ),
                  h('div', null,
                    h('div', { className: 'dph-field-label' }, '最终出站（Pipeline 后）'),
                    h('pre', { className: 'dph-pre' }, JSON.stringify(cap.headersAfter, null, 2)),
                  ),
                ),
              )),
            )),
        ),

        (dirty || status) && h('div', { className: 'dph-footer' },
          status && h('span', { className: status.kind === 'ok' ? 'dph-status-ok' : 'dph-status-err' }, status.text),
          h('div', { className: 'dph-footer-actions' },
            dirty && h('button', { type: 'button', className: 'dph-btn-secondary', onClick: reset, disabled: saving }, '取消'),
            h('button', {
              type: 'button',
              className: 'dph-btn-primary',
              onClick: save,
              disabled: saving || !dirty || snap.writable === false,
            }, saving ? '保存中…' : '保存'),
          ),
        ),
      )
    }

    function SectionIcon({ size = 16 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('path', { d: 'M4 7h16M4 12h10M4 17h13' }),
        h('circle', { cx: 19, cy: 12, r: 2 }),
      )
    }

    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        const form = ctx.configForms.get(NAMESPACE)
        ctx.effect(
          () => ctx.configForms.whileServed([NAMESPACE], () => {
            const disposers = [
              ctx.slots.inject('settings.section', () => ctx.slots.register({
                name: 'settings.section',
                id: NAMESPACE,
                order: 45,
                label: () => 'Provider Headers',
              }, () => h(ProviderHeadersSection, { form }))),
              ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
                name: 'settings.section.icon',
                id: NAMESPACE,
              }, SectionIcon)),
              ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
                name: 'settings.models.provider-card',
                key: 'llm-pi-ai',
              }, ({ provider }) => h(ProviderCardBinding, { form, provider }))),
            ]
            return () => { for (const d of disposers) d?.() }
          }),
          'provider-headers: settings & models integration',
        )
      },
    }
  },
  meta: () => ({
    stylesheets: {
      'provider-headers.css': {
        text: () => `
          .dph-section {
            display: flex;
            flex-direction: column;
            gap: 12px;
            color: var(--dsw-alias-label-primary);
            font-size: 14px;
            line-height: 22px;
          }
          .dph-list {
            margin: 0;
            padding: 0;
            list-style: none;
            display: flex;
            flex-direction: column;
            gap: 12px;
          }
          .dph-list-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            padding: 4px 2px 0;
          }
          .dph-inline-actions {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
          }
          .dph-row-card {
            border: 0.5px solid var(--dsw-alias-settings-card-stroke);
            background: var(--dsw-alias-settings-card-fill);
            border-radius: var(--dsw-radius-xl);
            padding: 12px 14px;
            display: flex;
            flex-direction: column;
            gap: 14px;
          }
          .dph-row-card-open {
            border-color: transparent;
            background: var(--dsw-alias-bg-module-platform);
            padding: 14px 16px;
          }
          .dph-row-head {
            display: flex;
            align-items: center;
            gap: 10px;
            min-height: 28px;
          }
          .dph-row-identity {
            display: inline-flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 4px 8px;
            min-width: 0;
          }
          .dph-row-name {
            font-size: 14px;
            line-height: 22px;
            font-weight: 500;
            color: var(--dsw-alias-label-primary);
          }
          .dph-row-route {
            font-size: 12px;
            line-height: 18px;
            color: var(--dsw-alias-label-tertiary);
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          }
          .dph-row-summary {
            font-size: 12px;
            line-height: 18px;
            color: var(--dsw-alias-label-tertiary);
            overflow-wrap: anywhere;
          }
          .dph-tag {
            flex: none;
            padding: 1px 6px;
            border: 0.5px solid var(--dsw-alias-border-l3);
            border-radius: var(--dsw-radius-xs);
            font-size: 11px;
            line-height: 16px;
            color: var(--dsw-alias-label-secondary);
          }
          .dph-dot {
            display: inline-block;
            flex: none;
            width: 8px;
            height: 8px;
            border-radius: 50%;
          }
          .dph-dot-ok { background: var(--dsw-alias-state-success-primary); }
          .dph-dot-idle { background: var(--dsw-alias-border-l4); }
          .dph-row-actions {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            margin-left: auto;
          }
          .dph-btn-primary,
          .dph-btn-secondary,
          .dph-btn-danger {
            box-sizing: border-box;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 4px;
            height: 36px;
            padding: 0 14px;
            border: none;
            border-radius: var(--dsw-radius-md);
            font: inherit;
            font-size: 14px;
            line-height: 22px;
            cursor: pointer;
          }
          .dph-btn-primary {
            background: var(--dsw-alias-button-primary-fill);
            color: var(--dsw-alias-label-primary-foreground);
          }
          .dph-btn-primary:hover:not(:disabled) {
            background: var(--dsw-alias-button-primary-hover);
          }
          .dph-btn-secondary {
            border: 0.5px solid var(--dsw-alias-border-l3);
            background: transparent;
            color: var(--dsw-alias-label-primary);
          }
          .dph-btn-secondary:hover:not(:disabled) {
            background: var(--dsw-alias-interactive-bg-hover-solid);
          }
          .dph-btn-danger {
            background: transparent;
            color: var(--dsw-alias-state-error-primary);
          }
          .dph-btn-danger:hover:not(:disabled) {
            background: var(--dsw-alias-interactive-bg-hover-danger);
          }
          .dph-row-actions .dph-btn-secondary,
          .dph-row-actions .dph-btn-danger,
          .dph-btn-compact {
            height: 28px;
            padding: 0 10px;
            border-radius: var(--dsw-radius-sm);
            font-size: 12px;
            line-height: 18px;
          }
          .dph-btn-primary:disabled,
          .dph-btn-secondary:disabled,
          .dph-btn-danger:disabled {
            opacity: 0.4;
            cursor: default;
          }
          .dph-btn-primary:focus-visible,
          .dph-btn-secondary:focus-visible,
          .dph-btn-danger:focus-visible,
          .dph-input:focus-visible,
          .dph-select:focus-visible,
          .dph-textarea:focus-visible,
          .dph-switch:focus-visible,
          .dph-fold-toggle:focus-visible {
            outline: none;
            box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
          }
          .dph-editor-body {
            display: flex;
            flex-direction: column;
            gap: 14px;
          }
          .dph-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
            gap: 12px;
          }
          .dph-field {
            display: flex;
            flex-direction: column;
            gap: 6px;
            min-width: 0;
          }
          .dph-field-label {
            font-size: 12px;
            line-height: 18px;
            font-weight: 500;
            color: var(--dsw-alias-label-secondary);
          }
          .dph-hint {
            margin: 0;
            font-size: 12px;
            line-height: 18px;
            color: var(--dsw-alias-label-tertiary);
          }
          .dph-input,
          .dph-select,
          .dph-textarea {
            box-sizing: border-box;
            width: 100%;
            min-width: 0;
            padding: 7px 10px;
            border: 0.5px solid var(--dsw-alias-border-l3);
            border-radius: var(--dsw-radius-md);
            background: var(--dsw-alias-bg-layer-3);
            color: var(--dsw-alias-label-primary);
            font: inherit;
            font-size: 13px;
            line-height: 20px;
          }
          .dph-input,
          .dph-select {
            height: 36px;
          }
          .dph-select-compact {
            height: 28px;
            padding: 0 8px;
            width: auto;
            max-width: 260px;
            border-radius: var(--dsw-radius-sm);
            font-size: 12px;
            line-height: 18px;
          }
          .dph-textarea {
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            font-size: 12px;
            line-height: 18px;
            resize: vertical;
          }
          .dph-switch-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 16px;
          }
          .dph-switch {
            position: relative;
            flex: none;
            width: 36px;
            height: 20px;
            padding: 2px;
            border: none;
            border-radius: 999px;
            background: var(--dsw-alias-border-l4);
            cursor: pointer;
            transition: background 0.15s ease;
          }
          .dph-switch-on {
            background: var(--dsw-alias-button-primary-fill);
          }
          .dph-switch-thumb {
            display: block;
            width: 16px;
            height: 16px;
            border-radius: 50%;
            background: var(--dsw-alias-label-primary-foreground);
            transition: transform 0.15s ease;
          }
          .dph-switch-on .dph-switch-thumb {
            transform: translateX(16px);
          }
          .dph-divider {
            height: 0.5px;
            background: var(--dsw-alias-border-l2);
          }
          .dph-fold {
            display: flex;
            flex-direction: column;
            gap: 10px;
            padding-top: 8px;
            border-top: 0.5px solid var(--dsw-alias-border-l2);
          }
          .dph-fold-toggle {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 0;
            border: none;
            background: transparent;
            color: var(--dsw-alias-label-primary);
            font: inherit;
            font-size: 13px;
            font-weight: 500;
            line-height: 20px;
            cursor: pointer;
            align-self: flex-start;
          }
          .dph-chevron {
            transition: transform 0.15s ease;
            color: var(--dsw-alias-label-secondary);
          }
          .dph-chevron-open {
            transform: rotate(180deg);
          }
          .dph-fold-body {
            padding-top: 2px;
          }
          .dph-footer {
            position: sticky;
            bottom: 0;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            padding: 12px 0 4px;
            background: var(--dsw-alias-bg-layer-1, transparent);
          }
          .dph-footer-actions {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            margin-left: auto;
          }
          .dph-status-ok {
            font-size: 12px;
            color: var(--dsw-alias-state-success-primary);
          }
          .dph-status-err {
            font-size: 12px;
            color: var(--dsw-alias-state-error-primary);
          }
          .dph-captures {
            display: flex;
            flex-direction: column;
            gap: 8px;
          }
          .dph-capture-item {
            border: 0.5px solid var(--dsw-alias-border-l2);
            border-radius: var(--dsw-radius-md);
            background: var(--dsw-alias-bg-module-platform);
            padding: 8px 10px;
          }
          .dph-capture-head {
            display: flex;
            align-items: center;
            gap: 8px;
            flex-wrap: wrap;
            cursor: pointer;
          }
          .dph-capture-body {
            margin-top: 10px;
          }
          .dph-pre {
            margin: 6px 0 0;
            padding: 8px 10px;
            border-radius: var(--dsw-radius-sm);
            border: 0.5px solid var(--dsw-alias-border-l2);
            background: var(--dsw-alias-bg-layer-3);
            color: var(--dsw-alias-label-primary);
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            font-size: 11.5px;
            line-height: 16px;
            overflow: auto;
            max-height: 220px;
          }
          /* Inline strip inside Settings -> Models provider card */
          .dph-inline-strip {
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 8px 12px;
            padding: 8px 10px;
            border-radius: var(--dsw-radius-md);
            border: 0.5px solid var(--dsw-alias-border-l2);
            background: var(--dsw-alias-bg-layer-3);
          }
          .dph-inline-left,
          .dph-inline-right {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            min-width: 0;
          }
          .dph-inline-label {
            font-size: 12px;
            line-height: 18px;
            font-weight: 500;
            color: var(--dsw-alias-label-secondary);
          }
          .dph-inline-note {
            width: 100%;
            font-size: 11px;
            line-height: 16px;
            color: var(--dsw-alias-label-tertiary);
          }
          .dph-inline-err {
            font-size: 12px;
            color: var(--dsw-alias-state-error-primary);
          }
        `,
      },
    },
  }),
})
