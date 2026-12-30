import {
  agentReadBoundary,
  noButtonSizeOverride,
  noComments,
  noRawUiHtml,
} from './scripts/lint-rules/existingRules.mjs';
import {
  noCrossLayerImports,
  noLibraryMonkeyPatch,
  noMarkdownParsingOutsideMarkdownLayer,
} from './scripts/lint-rules/layerRules.mjs';
import { noUnsafeJsonParse } from './scripts/lint-rules/noBlindTypeAssertion.mjs';
import {
  domainTestFilenames,
  maxTestCaseLines,
  noCliSpawn,
  noLogicInTests,
  noNodeChildProcess,
  noSubprocessInFastTests,
} from './scripts/lint-rules/testRules.mjs';
import {
  noHandrolledBadge,
  noRawAssetFetch,
  noSilentUiSlice,
  noUnboundedPagesScan,
  requireTableFrame,
} from './scripts/lint-rules/uiQualityRules.mjs';

export {
  agentReadBoundary,
  domainTestFilenames,
  maxTestCaseLines,
  noButtonSizeOverride,
  noCliSpawn,
  noComments,
  noCrossLayerImports,
  noHandrolledBadge,
  noLibraryMonkeyPatch,
  noLogicInTests,
  noMarkdownParsingOutsideMarkdownLayer,
  noNodeChildProcess,
  noRawAssetFetch,
  noRawUiHtml,
  noSilentUiSlice,
  noSubprocessInFastTests,
  noUnboundedPagesScan,
  noUnsafeJsonParse,
  requireTableFrame,
};

export default {
  rules: {
    'no-comments': noComments,
    'no-raw-ui-html': noRawUiHtml,
    'no-button-size-override': noButtonSizeOverride,
    'agent-read-boundary': agentReadBoundary,
    'no-logic-in-tests': noLogicInTests,
    'max-test-case-lines': maxTestCaseLines,
    'domain-test-filenames': domainTestFilenames,
    'no-node-child-process': noNodeChildProcess,
    'no-cli-spawn': noCliSpawn,
    'no-subprocess-in-fast-tests': noSubprocessInFastTests,
    'no-markdown-parsing-outside-markdown-layer': noMarkdownParsingOutsideMarkdownLayer,
    'no-cross-layer-imports': noCrossLayerImports,
    'no-library-monkey-patch': noLibraryMonkeyPatch,
    'no-unsafe-json-parse': noUnsafeJsonParse,
    'no-handrolled-badge': noHandrolledBadge,
    'require-table-frame': requireTableFrame,
    'no-raw-asset-fetch': noRawAssetFetch,
    'no-silent-ui-slice': noSilentUiSlice,
    'no-unbounded-pages-scan': noUnboundedPagesScan,
  },
};
