import { build } from 'esbuild'
import { copyFile, readFile, writeFile } from 'node:fs/promises'

await copyFile('src/site.js', 'assets/site.js')
await build({
  entryPoints: ['src/engine.js'],
  bundle: true,
  globalName: 'Agentix',
  format: 'iife',
  outfile: 'assets/engine.js',
  minify: true,
})

// A missing URL can be arbitrarily deep. Embed the licensed display font.
const errorPage = await readFile('src/error.html', 'utf8')
const display = await readFile('assets/schibsted.woff2')
await writeFile(
  '404.html',
  errorPage.replace('FONT_DATA', display.toString('base64')),
)
