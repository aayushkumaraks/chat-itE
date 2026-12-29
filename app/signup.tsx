// File: app/signup.tsx
import { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  Alert,
  Pressable,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useChatEngine } from '../lib/ChatEngineContext';

const generateUsername = () => {
  const animals = ['fox', 'lion', 'panda', 'tiger', 'wolf', 'otter', 'koala', 'hawk'];
  const randomAnimal = animals[Math.floor(Math.random() * animals.length)];
  const randomNum = Math.floor(Math.random() * 1000);
  return `chatit_${randomAnimal}${randomNum}`;
};

export default function Signup() {
  const [username, setUsername] = useState('');
  const [suggested, setSuggested] = useState(generateUsername());
  const [creating, setCreating] = useState(false);
  const router = useRouter();
  const { createAccount } = useChatEngine();

  const handleSignup = async () => {
    const name = username.trim().toLowerCase();
    if (!name) {
      Alert.alert('Username required', 'Choose a username to create your offline E2EE identity.');
      return;
    }

    setCreating(true);
    try {
      await createAccount(name);
      router.replace('/home/messages');
    } catch (err) {
      Alert.alert('Failed to create identity', String(err));
    } finally {
      setCreating(false);
    }
  };

  const applySuggestion = () => {
    setUsername(suggested);
    setSuggested(generateUsername());
  };

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Create Offline Identity</Text>
      <Text style={styles.subtitle}>
        Generates Ed25519 + X25519 keys locally on your device. No internet or phone number required.
      </Text>
      <TextInput
        value={username}
        onChangeText={setUsername}
        placeholder="Enter unique username"
        style={styles.input}
        placeholderTextColor="#888"
        autoCapitalize="none"
        autoCorrect={false}
      />
      <TouchableOpacity
        style={[styles.btn, creating && styles.btnDisabled]}
        onPress={handleSignup}
        disabled={creating}
      >
        {creating ? (
          <ActivityIndicator color="#fff" />
        ) : (
          <Text style={styles.btnText}>Create Identity</Text>
        )}
      </TouchableOpacity>
      <Pressable onPress={applySuggestion}>
        <Text style={styles.suggest}>Try "{suggested}"</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
    justifyContent: 'center',
    padding: 24,
  },
  title: {
    color: 'white',
    fontSize: 24,
    fontWeight: '700',
    marginBottom: 8,
    textAlign: 'center',
  },
  subtitle: {
    color: '#999',
    fontSize: 13,
    marginBottom: 24,
    textAlign: 'center',
    lineHeight: 18,
  },
  input: {
    borderWidth: 1,
    borderColor: '#333',
    backgroundColor: '#1e1e1e',
    color: '#fff',
    padding: 14,
    borderRadius: 10,
    marginBottom: 16,
    fontSize: 16,
  },
  btn: {
    backgroundColor: '#0a84ff',
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: 'center',
  },
  btnDisabled: {
    opacity: 0.6,
  },
  btnText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  suggest: {
    color: '#bbb',
    marginTop: 18,
    textAlign: 'center',
    textDecorationLine: 'underline',
  },
});
