const fs = require('node:fs');
const path = require('node:path');

const fixture = process.argv[2];
const evidence = process.cwd();
const ts = require(path.join(evidence, 'compiler', 'typescript.js'));
const project = path.join(evidence, 'consumer');
const packageDirectory = path.join(project, 'node_modules', 'date-fns');
const entry = 'consumer.mts';
const configName = 'tsconfig.json';
const configPath = path.join(project, configName);
fs.mkdirSync(packageDirectory, { recursive: true });
fs.copyFileSync(path.join(fixture, entry), path.join(project, entry));
fs.copyFileSync(path.join(fixture, configName), configPath);
fs.copyFileSync(
  path.join(fixture, 'index.js.txt'),
  path.join(packageDirectory, 'index.js'),
);

const manifests = JSON.parse(
  fs.readFileSync(path.join(fixture, 'manifests.json'), 'utf8'),
);
const config = ts.readConfigFile(configPath, ts.sys.readFile);
if (config.error)
  throw Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
const { options, fileNames, errors } = ts.parseJsonConfigFileContent(
  config.config,
  ts.sys,
  project,
);
if (errors.length)
  throw Error(ts.flattenDiagnosticMessageText(errors[0].messageText, '\n'));

const input = {
  package: 'date-fns',
  versions: manifests.map(({ version }) => version),
  consumer: fs.readFileSync(path.join(project, entry), 'utf8'),
  compilerOptions: config.config.compilerOptions,
  typescript: ts.version,
};
const actual = Object.fromEntries(
  manifests.map((manifest) => {
    fs.writeFileSync(
      path.join(packageDirectory, 'package.json'),
      JSON.stringify(manifest),
    );
    const declarations = path.join(fixture, `v${manifest.version}`);
    if (fs.existsSync(declarations)) {
      for (const file of fs.readdirSync(declarations)) {
        fs.copyFileSync(
          path.join(declarations, file),
          path.join(packageDirectory, file.slice(0, -'.txt'.length)),
        );
      }
    }

    const program = ts.createProgram(fileNames, options);
    const diagnostics = ts.getPreEmitDiagnostics(program).map((diagnostic) => ({
      code: `TS${diagnostic.code}`,
      file: diagnostic.file ? path.basename(diagnostic.file.fileName) : null,
    }));
    return [
      manifest.version,
      { typeCheckPassed: diagnostics.length === 0, diagnostics },
    ];
  }),
);

process.stdout.write(JSON.stringify({ input, actual }));
