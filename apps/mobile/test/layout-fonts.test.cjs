const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./render-harness.cjs');

for (const os of ['web', 'android']) test(`${os} font loading preserves the expected first render`, () => {
  const globals = { process: { env: { EXPO_OS: os } } };
  const AppProvider = () => {};
  let fonts;
  let status = [false, null];
  const { default: Root } = load('app/_layout.tsx', {
    'react-native': { View: 'view', useWindowDimensions: () => ({ height: 900 }) },
    'expo-router': {}, 'react-native-safe-area-context': {}, 'expo-status-bar': {},
    './(tabs)/settings': {}, '../lib/local-drafts': {}, '../lib/message-notifications':{useMessageNotifications(){}},'../components/desktop-shell': {},
    '../lib/app-state': { AppProvider },
    'expo-font': { FontDisplay: { SWAP: 'swap' }, useFonts(sources) { fonts = sources; return status; } },
    '@expo-google-fonts/inter/400Regular': { Inter_400Regular: 1 },
    '@expo-google-fonts/inter/500Medium': { Inter_500Medium: 2 },
    '@expo-google-fonts/inter/600SemiBold': { Inter_600SemiBold: 3 },
    '@expo-google-fonts/inter/700Bold': { Inter_700Bold: 4 },
  }, globals);
  const { fonts: theme } = load('lib/theme.ts', {}, globals);
  const firstRender = Root();
  if (os === 'web') {
    assert.equal(firstRender.type, AppProvider);
    assert.equal(firstRender.props.children.props.style.maxHeight, 900);
    assert.deepEqual(Object.values(fonts).map(source => source.display), Array(4).fill('swap'));
    assert.equal(theme.regular, 'Inter_400Regular, system-ui, sans-serif');
  } else {
    assert.equal(firstRender, null);
    assert.deepEqual(Object.values(fonts), [1, 2, 3, 4]);
    assert.equal(theme.regular, 'Inter_400Regular');
    status = [true, null];
    assert.equal(Root().type, AppProvider);
  }
});
