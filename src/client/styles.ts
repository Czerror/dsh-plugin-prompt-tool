export function installClientStyles(sheets: readonly string[]): () => void {
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-plugin-prompt-tool'
  tag.textContent = sheets.join('\n')
  document.head.appendChild(tag)
  return () => tag.remove()
}
