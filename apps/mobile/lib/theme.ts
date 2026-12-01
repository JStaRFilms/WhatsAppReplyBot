export type ThemeChoice = 'system' | 'light' | 'dark';
export const palettes = {
  dark: { background: '#111418', surface: '#22262D', text: '#F3F5F7', muted: '#A2AAB4',
    border: '#30363E', accent: '#7AA9FF', accentText: '#111418', outgoing: '#293B55', outgoingMuted: '#A2AAB4', accentSoft: '#1D2A3C', danger: '#FFB0B0', manual: '#F4BE74', manualSoft: '#352A1D', auto: '#8DD5AA', autoSoft: '#1B3025' },
  light: { background: '#F7F8FA', surface: '#FFFFFF', text: '#151B23', muted: '#617081',
    border: '#E0E5EC', accent: '#2C68D4', accentText: '#FFFFFF', outgoing: '#DCE8FA', outgoingMuted: '#566374', accentSoft: '#EAF0FC', danger: '#AB2634', manual: '#885316', manualSoft: '#FFF0D9', auto: '#246E41', autoSoft: '#E2F3E8' },
};
export type Palette = typeof palettes.dark;
const fontFamily = (name: string) => process.env.EXPO_OS === 'web' ? `${name}, system-ui, sans-serif` : name;
export const fonts = { regular: fontFamily('Inter_400Regular'), medium: fontFamily('Inter_500Medium'),
  semibold: fontFamily('Inter_600SemiBold'), bold: fontFamily('Inter_700Bold') };
