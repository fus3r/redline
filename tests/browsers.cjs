// Runs every browser suite at the same time. Each has its own helper, port, data and copy of the extension.
const {spawn} = require('child_process'), path = require('path');
const suites = process.argv.slice(2).length ? process.argv.slice(2) : ['edges', 'life', 'editorial', 'suggestion', 'apply-key', 'page', 'place', 'hostile'];
Promise.all(suites.map(name => new Promise(done => {
  const from = Date.now();
  const run = spawn(process.execPath, [path.join(__dirname, name + '.cjs')]);
  let text = '';
  for (const pipe of [run.stdout, run.stderr]) pipe.on('data', part => { text += part; });
  run.on('close', code => { console.log(`== ${name}: ${code ? 'FAILED' : 'passed'} in ${Math.round((Date.now() - from) / 1000)} s\n${text}`); done(code); });
}))).then(codes => process.exit(codes.some(Boolean) ? 1 : 0));
