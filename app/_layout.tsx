// File: app/_layout.tsx
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import * as SplashScreen from 'expo-splash-screen';
import { ThemeProvider } from '../constants/theme';
import { ChatEngineProvider } from '../lib/ChatEngineContext';

export default function Layout() {
  useEffect(() => {
    void SplashScreen.hideAsync();
  }, []);

  return (
    <ThemeProvider>
      <ChatEngineProvider>
        <StatusBar style="light" />
        <Stack screenOptions={{ headerShown: false }} />
      </ChatEngineProvider>
    </ThemeProvider>
  );
}
