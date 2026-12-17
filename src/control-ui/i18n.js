const key = 'gemux.locale'

function readLocale() {
  if (typeof window === 'undefined') return 'zh-CN'
  try {
    return window.localStorage?.getItem(key) === 'en' ? 'en' : 'zh-CN'
  } catch {
    return 'zh-CN'
  }
}

export const locale = readLocale()
export const t = (zh, en) => locale === 'en' ? en : zh

export function languagePicker(hasDraft = false) {
  const row = document.createElement('label')
  row.className = 'unit language'
  const label = document.createElement('span')
  label.className = 'label grow'
  label.textContent = t('界面语言', 'Language')
  const select = document.createElement('select')
  select.add(new Option('简体中文', 'zh-CN'))
  select.add(new Option('English', 'en'))
  select.value = locale
  select.onchange = () => {
    const next = select.value
    select.value = locale
    try {
      localStorage.setItem(key, next)
    } catch {
      select.setCustomValidity(t('请允许本站保存偏好设置。', 'Allow site storage to save your preference.'))
      select.reportValidity()
      return
    }
    location.reload()
  }
  if (hasDraft) {
    select.disabled = true
    const hint = document.createElement('span')
    hint.className = 'hint'
    hint.textContent = t('请先应用或放弃修改，再切换语言。', 'Apply or discard changes before switching languages.')
    label.append(hint)
  }
  row.append(label, select)
  return row
}
