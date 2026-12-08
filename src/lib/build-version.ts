export interface BuildVersionMeta {
  baseVersion: string
  commitShort?: string | null
  isDirty?: boolean
  builtAt: Date
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 生成本地打包展示用的构建指纹，例如 `0.4.22+1825a9f (12-08 11:02)`。 */
export function formatLocalVersionName(meta: BuildVersionMeta): string {
  const month = pad2(meta.builtAt.getMonth() + 1)
  const day = pad2(meta.builtAt.getDate())
  const hours = pad2(meta.builtAt.getHours())
  const minutes = pad2(meta.builtAt.getMinutes())
  const commit = meta.commitShort?.trim() || 'local'
  const dirty = meta.isDirty ? '*' : ''
  return `${meta.baseVersion}+${commit}${dirty} (${month}-${day} ${hours}:${minutes})`
}

/** 格式化界面显示的版本号：优先展示本地构建指纹，正式发布包则回退纯数字版本。 */
export function formatDisplayVersion(manifest: { version: string; version_name?: string }): string {
  const label = manifest.version_name?.trim() || manifest.version
  return `v${label}`
}
