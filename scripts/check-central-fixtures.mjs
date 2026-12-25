import ts from 'typescript';

const config = ts.getParsedCommandLineOfConfigFile('tsconfig.central-fixtures.json', {}, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic(diagnostic) { throw Error(String(diagnostic.messageText)); },
});
const program = ts.createProgram(config.fileNames, config.options);
const checker = program.getTypeChecker();
const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
if (diagnostics.length) {
  console.error(ts.formatDiagnostics(diagnostics, { ...ts.sys, getCanonicalFileName: name => name, getNewLine: () => '\n' }));
  process.exitCode = 1;
}
// A dropped Promise is valid TypeScript even when a fixture mutates real Central state.
for (const file of program.getSourceFiles()) {
  if (file.isDeclarationFile || !/\/apps\/(?:(?:ios|android)\/test-fixtures\/|desktop\/test\/|server\/src\/memory-(?:integration|pipeline)\.ts$)/.test(file.fileName)) continue;
  function visit(node) {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) &&
        !['test', 'it'].includes(node.expression.expression.getText(file)) &&
        checker.getTypeAtLocation(node.expression).getProperty('catch') &&
        checker.getPromisedTypeOfPromise(checker.getTypeAtLocation(node.expression))) {
      console.error(file.fileName + ':' + (file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1) + ' await or return ' + node.expression.expression.getText(file));
      process.exitCode = 1;
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}
