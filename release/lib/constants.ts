/** Edits generator-jhipster's bom constants, the same changes as the "Prepare for X release" commits. */

export const GENERATOR_CONSTANTS = 'generators/generator-constants.ts';
export const BUILD_MATRIX_CONSTANTS = '.blueprint/github-build-matrix/support/integration-test-constants.ts';
/** Where generated React apps get react-jhipster: an npm version for releases, or sometimes github:jhipster/react-jhipster#main in between. */
export const REACT_PACKAGE = 'generators/react/resources/package.json';

const replaceOnce = (text: string, pattern: RegExp, replacement: string, what: string): string => {
  if (!pattern.test(text)) throw new Error(`Couldn't find ${what}. Has the file changed?`);
  return text.replace(pattern, replacement);
};

export const readDependenciesVersion = (text: string): string => {
  const match = /export const JHIPSTER_DEPENDENCIES_VERSION = '([^']+)';/.exec(text);
  if (!match) throw new Error(`Couldn't find JHIPSTER_DEPENDENCIES_VERSION in ${GENERATOR_CONSTANTS}.`);
  return match[1];
};

export const setDependenciesVersion = (text: string, version: string): string =>
  replaceOnce(text, /export const JHIPSTER_DEPENDENCIES_VERSION = '[^']+';/, `export const JHIPSTER_DEPENDENCIES_VERSION = '${version}';`, 'JHIPSTER_DEPENDENCIES_VERSION');

export const readBomBuild = (text: string): { force: boolean; ref: string } => ({
  force: /const FORCE_BUILD_JHIPSTER_BOM = true;/.test(text),
  ref: /export const JHIPSTER_BOM_BRANCH = '([^']+)';/.exec(text)?.[1] ?? '',
});

/**
 * For a release, CI uses the released bom: no source build, and when a job does build it, it checks out
 * the bom's release tag. The old value, 'release', named a branch jhipster-bom doesn't have, which broke
 * Generators CI until "Prepare for next release" merged.
 */
export const setBomBuild = (text: string, force: boolean, ref: string): string =>
  replaceOnce(
    replaceOnce(text, /const FORCE_BUILD_JHIPSTER_BOM = (true|false);/, `const FORCE_BUILD_JHIPSTER_BOM = ${force};`, 'FORCE_BUILD_JHIPSTER_BOM'),
    /export const JHIPSTER_BOM_BRANCH = '[^']*';/,
    `export const JHIPSTER_BOM_BRANCH = '${ref}';`,
    'JHIPSTER_BOM_BRANCH',
  );

/** The Java version generator-jhipster recommends, like '21'. */
export const readRecommendedJava = (text: string): string => {
  const match = /export const RECOMMENDED_JAVA_VERSION = '(\d+)';/.exec(text);
  if (!match) throw new Error(`Couldn't find RECOMMENDED_JAVA_VERSION in ${GENERATOR_CONSTANTS}.`);
  return match[1];
};

export const readReactJhipster = (text: string): string => {
  const match = /"react-jhipster": "([^"]+)"/.exec(text);
  if (!match) throw new Error(`Couldn't find react-jhipster in ${REACT_PACKAGE}.`);
  return match[1];
};

export const setReactJhipster = (text: string, value: string): string => replaceOnce(text, /"react-jhipster": "[^"]+"/, `"react-jhipster": "${value}"`, 'react-jhipster');
