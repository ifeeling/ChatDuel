export const COMPOSER_INPUT_MAX_HEIGHT = 200
// 跟 #input 的单行 min-height(28px)对应,超过这个高度才算"多行"。
export const COMPOSER_INPUT_SINGLE_LINE_HEIGHT = 28

/**
 * 同步底部共享输入框的高度与容器展开状态。
 * 清空内容时直接清除内联高度并去掉 .grown，避免程序清空 value 后残留 200px 空白遮挡面板。
 */
export function resizeComposerTextarea(
  inputEl: HTMLTextAreaElement,
  slotEl: HTMLElement,
  expanded: boolean,
): void {
  if (expanded) return
  if (!inputEl.value) {
    inputEl.style.height = ''
    slotEl.classList.remove('grown')
    return
  }
  inputEl.style.height = 'auto'
  const height = Math.min(inputEl.scrollHeight, COMPOSER_INPUT_MAX_HEIGHT)
  inputEl.style.height = `${height}px`
  // #composer-textbox-slot 占位高度固定不变(见 CSS),真正长高的 #composer-textbox
  // 是绝对定位浮层,从槽位底部往上盖在 AI 面板上层——两边的工具栏和面板高度都不受影响。
  slotEl.classList.toggle('grown', height > COMPOSER_INPUT_SINGLE_LINE_HEIGHT + 4)
}
