// File: app/index.tsx
import { useEffect } from 'react';
import { View, Image, StyleSheet, ActivityIndicator } from 'react-native';
import { useRouter } from 'expo-router';
import { useChatEngine } from '../lib/ChatEngineContext';

export default function Index() {
  const router = useRouter();
  const { ready, identity } = useChatEngine();

  useEffect(() => {
    if (!ready) return;
    if (identity) {
      router.replace('/home/messages');
    } else {
      router.replace('/signup');
    }
  }, [ready, identity, router]);

  return (
    <View style={styles.container}>
      <Image source={require('../assets/icon.png')} style={styles.logo} />
      <ActivityIndicator color="#0a84ff" style={styles.spinner} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
    justifyContent: 'center',
    alignItems: 'center',
  },
  logo: {
    width: 100,
    height: 100,
    resizeMode: 'contain',
  },
  spinner: {
    marginTop: 20,
  },
});
