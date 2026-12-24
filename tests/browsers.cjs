// Runs the browser suites, one for each core at a time and the longest first. Each has its own helper, port, data and copy of the extension.
const {spawn} = require('child_process'), path = require('path'), os = require('os');
const suites = process.argv.slice(2).length ? process.argv.slice(2) : ['life', 'hostile', 'edges', 'suggestion', 'editorial', 'page', 'place', 'apply-key'];
let failed = 0;
const run = name => new Promise(done => {
  const from = Date.now(), suite = spawn(process.execPath, [path.join(__dirname, name + '.cjs')]);
  let text = '';
  for (const pipe of [suite.stdout, suite.stderr]) pipe.on('data', part => { text += part; });
  suite.on('close', code => {
    if (code) failed++;
    console.log(`== ${name}: ${code ? 'FAILED' : 'passed'} in ${Math.round((Date.now() - from) / 1000)} s\n${text}`);
    done();
  });
});
const next = async () => { while (suites.length) await run(suites.shift()); };
Promise.all(Array.from({length: Math.max(2, os.availableParallelism())}, next)).then(() => process.exit(failed ? 1 : 0));
