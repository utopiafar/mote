import ts from 'typescript';

const config = ts.getParsedCommandLineOfConfigFile('tsconfig.central-fixtures.json', {}, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic(diagnostic) { throw Error(String(diagnostic.messageText)); },
});
// The desktop host tests are outside its production tsconfig. Find the real
// Central clients by import, including dynamic imports of the server itself.
const desktop = ts.sys.readDirectory(ts.sys.resolvePath('apps/desktop/test'), ['.ts', '.tsx'])
  .filter(path => ts.preProcessFile(ts.sys.readFile(path)).importedFiles.some(({fileName}) =>
    /(?:^|\/)(?:central-fixture\.mjs$|server\/(?:src|dist)\/)/.test(fileName)));
const program = ts.createProgram([...config.fileNames, ...desktop], config.options);
const checker = program.getTypeChecker();
const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
if (diagnostics.length) {
  console.error(ts.formatDiagnostics(diagnostics, { ...ts.sys, getCanonicalFileName: name => name, getNewLine: () => '\n' }));
  process.exitCode = 1;
}
// A matcher like expect(promise).not.toBe(value) can silently pass.
function immediateExpectation(node) {
  const parent = node.parent;
  if (!ts.isCallExpression(parent) || !ts.isIdentifier(parent.expression) || parent.expression.text !== 'expect') return false;
  const matcher = parent.parent;
  return ts.isPropertyAccessExpression(matcher) && !['resolves', 'rejects'].includes(matcher.name.text);
}

// A dropped Promise is valid TypeScript even when a fixture mutates real Central state.
for (const file of program.getSourceFiles()) {
  if (file.isDeclarationFile || !/\/apps\/(?:(?:ios|android)\/test-fixtures\/|desktop\/test\/|server\/src\/memory-(?:integration|pipeline)\.ts$)/.test(file.fileName)) continue;
  function visit(node) {
    if (ts.isCallExpression(node) && (ts.isExpressionStatement(node.parent) || immediateExpectation(node)) &&
        !['test', 'it'].includes(node.expression.getText(file)) &&
        checker.getTypeAtLocation(node).getProperty('catch') &&
        checker.getPromisedTypeOfPromise(checker.getTypeAtLocation(node))) {
      console.error(file.fileName + ':' + (file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1) + ' await or return ' + node.expression.getText(file));
      process.exitCode = 1;
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}

// Web fixture adapters have their own DOM mocks. Inspect calls against the
// real Central signatures, including methods reached through shared fixtures.
const consumers = ts.sys.readDirectory('apps/web/test', ['.ts', '.tsx']);
const web = ts.createProgram([...consumers, ...config.fileNames.filter(path => path.endsWith('.d.ts'))], config.options);
const types = web.getTypeChecker();
function centralCall(call) {
  const declaration = types.getResolvedSignature(call)?.getDeclaration();
  if (!declaration) return false;
  if (/\/apps\/server\//.test(declaration.getSourceFile().fileName)) return true;
  // A local fixture often forwards a single Central operation, e.g. publish.
  if (!ts.isArrowFunction(declaration) || !ts.isCallExpression(declaration.body)) return false;
  const target = types.getResolvedSignature(declaration.body)?.getDeclaration();
  return /\/apps\/server\//.test(target?.getSourceFile().fileName ?? '');
}
for (const file of web.getSourceFiles()) {
  if (file.isDeclarationFile || !/(?:^|\/)apps\/web\/test\//.test(file.fileName)) continue;
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const parent = node.parent;
      const immediate = ts.isExpressionStatement(parent) || immediateExpectation(node) || ts.isElementAccessExpression(parent) ||
        ts.isNonNullExpression(parent) || ts.isPropertyAssignment(parent) ||
        (ts.isPropertyAccessExpression(parent) && !['then', 'catch', 'finally'].includes(parent.name.text));
      if (immediate && types.getPromisedTypeOfPromise(types.getTypeAtLocation(node)) && centralCall(node)) {
        console.error(file.fileName + ':' + (file.getLineAndCharacterOfPosition(node.getStart()).line + 1) +
          ' await Central ' + node.expression.getText(file));
        process.exitCode = 1;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}
