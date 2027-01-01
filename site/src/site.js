const motion = matchMedia('(prefers-reduced-motion:reduce)')
const onScroll = () => document.body.classList.toggle('scrolled', scrollY > 24)
addEventListener('scroll', onScroll)
onScroll()
let loaded = false
function init() {
  document.documentElement.dataset.motion = motion.matches ? 'reduce' : 'full'
  if (loaded || motion.matches || navigator.connection?.saveData) return
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    antialias: true,
  })
  if (!gl) return
  const info = gl.getExtension('WEBGL_debug_renderer_info')
  if (
    info &&
    /swiftshader|llvmpipe|microsoft basic render driver|softpipe/i.test(
      gl.getParameter(info.UNMASKED_RENDERER_WEBGL),
    ) &&
    new URLSearchParams(location.search).get('tier') !== 'full'
  )
    return
  loaded = true
  const script = document.createElement('script')
  script.src = 'assets/engine.js'
  script.onload = () => window.Agentix.mount(canvas, gl, motion)
  document.head.append(script)
}
motion.addEventListener('change', init)
requestAnimationFrame(() => requestAnimationFrame(init))
// The same control links to the command block without scripting.
const setup = document.querySelector('#hero .cli a')
const copy = document.createElement('button')
copy.setAttribute('aria-label', 'Copy git clone, cd agentix and ./agentix up')
copy.append(...setup.childNodes)
copy.querySelector('span').textContent = 'Copy setup'
setup.replaceWith(copy)
for (const btn of document.querySelectorAll('.cli button')) {
  btn.hidden = false
  const code = document.querySelector('#finale code')
  const label = btn.querySelector('span') || btn
  const initial = label.textContent
  let timer
  btn.setAttribute('aria-live', 'polite')
  btn.onclick = async () => {
    clearTimeout(timer)
    try {
      await navigator.clipboard.writeText(
        btn.closest('#hero')
          ? code.textContent.replace('\n', ' && ')
          : code.textContent,
      )
      label.textContent = 'Copied'
      btn.classList.add('ok')
      dispatchEvent(new Event('press-seed'))
    } catch {
      code.scrollIntoView({ block: 'center' })
      const range = document.createRange()
      range.selectNodeContents(code)
      const selection = getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      label.textContent = /Mac/.test(navigator.platform) ? '⌘C' : 'Ctrl+C'
    }
    timer = setTimeout(() => {
      btn.classList.remove('ok')
      label.textContent = initial
    }, 1600)
  }
}
