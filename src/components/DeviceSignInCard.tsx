import { useCallback, useEffect, useState } from 'react';
import { Platform, StyleSheet, Switch, View } from 'react-native';

import { getAuthClient } from '@/api';
import { toProviderError } from '@/api/errors';
import type { RegisteredDevice } from '@/api/types';
import { afterDeviceRemoved, DEVICE_NAME_MAX, deviceSignInStatus, reconcileEnrolment, turnOnDeviceSignIn, type DeviceSignInStatus } from '@/device/deviceSignIn';
import { useSingleFlight } from '@/hooks/useSingleFlight';
import { confirmAction } from '@/lib/confirmAction';
import { formatDateTime } from '@/lib/dates';
import { useSession } from '@/state/session';
import { showToast } from '@/state/toast';
import { colors, spacing } from '@/theme';

import { AppText } from './AppText';
import { Button } from './Button';
import { Card } from './Card';
import { InlineMessage } from './StateViews';
import { TextField } from './TextField';

/**
 * "Sign in with Face ID" for this phone, and the phones it is turned on for.
 *
 * Shown ONLY when the phone can do it and the backend accepts it; otherwise this renders nothing and the
 * rest of the app is exactly as it was. Turning it on takes the authenticator code; removing a phone takes
 * a fresh check as well. The password and the code keep working whatever is chosen here.
 */
export function DeviceSignInCard() {
  const session = useSession((state) => state.session);
  const accepts = session?.capabilities.deviceKeys === true;
  const userId = session?.user.id ?? null;
  const [status, setStatus] = useState<DeviceSignInStatus | null>(null);
  const [devices, setDevices] = useState<{ items: RegisteredDevice[]; max: number } | null>(null);
  const [name, setName] = useState(Platform.OS === 'android' ? 'My Android phone' : 'My iPhone');
  const [error, setError] = useState<string | null>(null);

  const signOut = useSession((state) => state.signOut);
  const load = useCallback(async () => {
    const first = await deviceSignInStatus(accepts);
    if (!first.offered) {
      setStatus(first);
      return;
    }
    try {
      const list = (await getAuthClient().deviceKeys?.list()) ?? null;
      // The backend's list decides whether this phone is still registered (it is forgotten only if it is not there).
      if (list) await reconcileEnrolment(list.items);
      setDevices(list);
    } catch (caught) {
      const providerError = toProviderError(caught);
      // The session ended (it was one the removed phone had opened, say): signed out, in the usual way.
      if (providerError.kind === 'unauthorized') {
        void signOut('expired');
        return;
      }
      setError(providerError.userMessage);
    }
    setStatus(await deviceSignInStatus(accepts));
  }, [accepts, signOut]);
  useEffect(() => {
    let live = true;
    void deviceSignInStatus(accepts).then(async (next) => {
      if (!live) return;
      setStatus(next);
      if (!next.offered) return;
      try {
        const list = (await getAuthClient().deviceKeys?.list()) ?? null;
        if (list) await reconcileEnrolment(list.items);
        const after = await deviceSignInStatus(accepts);
        if (!live) return;
        setDevices(list);
        setStatus(after);
      } catch (caught) {
        if (live) setError(toProviderError(caught).userMessage);
      }
    });
    return () => {
      live = false;
    };
  }, [accepts]);

  const turnOn = useSingleFlight(async () => {
    if (!status) return;
    setError(null);
    if (name.trim() === '') {
      setError('Give this phone a name, so you can recognise it in the list.');
      return;
    }
    try {
      const device = await turnOnDeviceSignIn(name, {
        code: `Turn on signing in with ${status.name} for this phone ("${name.trim()}").`,
        biometric: `Turn on signing in with ${status.name}`,
      });
      // Cancelled, or the phone's check did not pass: nothing was turned on.
      if (device) showToast(`Signing in with ${status.name} is on for this phone`);
      else setError(`Signing in with ${status.name} was not turned on.`);
    } catch (caught) {
      setError(toProviderError(caught).userMessage);
    }
    await load();
  });

  const remove = useSingleFlight(async (device: RegisteredDevice) => {
    setError(null);
    const confirmed = await confirmAction({
      title: 'Remove this phone?',
      message: `"${device.name}" will no longer be able to sign in with its own check, and is signed out wherever it had signed in that way. Your password and authenticator code are not changed.`,
      confirmLabel: 'Remove phone',
      tone: 'danger',
      stepUp: { action: 'device.remove', payload: { deviceId: device.id } },
    });
    if (!confirmed) return;
    try {
      await getAuthClient().deviceKeys?.remove(device.id);
      await afterDeviceRemoved(device.id);
      showToast('Phone removed');
    } catch (caught) {
      setError(toProviderError(caught).userMessage);
    }
    await load();
  });

  if (!session || !status?.offered) return null;

  const mine = status.enrolment && status.enrolment.userId === userId ? status.enrolment.deviceId : null;
  const thisPhone = devices?.items.find((device) => device.id === mine) ?? null;
  const busy = turnOn.busy || remove.busy;
  const full = devices !== null && devices.items.length >= devices.max;
  const switchOff = busy || devices === null || (thisPhone === null && full);

  return (
    <Card>
      <View style={styles.block} testID="device-sign-in-card">
        <View style={styles.row}>
          <View style={styles.text}>
            <AppText variant="title" accessibilityRole="header">{`Sign in with ${status.name}`}</AppText>
            <AppText tone="muted">{`Use ${status.name} on this phone to sign in and to confirm payments, in place of your password and authenticator code. You can always use your password and a code instead.`}</AppText>
          </View>
          <Switch
            value={thisPhone !== null}
            disabled={switchOff}
            accessibilityState={{ disabled: switchOff, checked: thisPhone !== null }}
            onValueChange={(on) => {
              if (on && !thisPhone) turnOn.run();
              else if (!on && thisPhone) remove.run(thisPhone);
            }}
            accessibilityLabel={`Sign in with ${status.name} on this phone`}
            trackColor={{ true: colors.primary }}
            testID="device-sign-in-switch"
          />
        </View>
        {error ? (
          <View testID="device-sign-in-error">
            <InlineMessage tone="danger">{error}</InlineMessage>
          </View>
        ) : null}
        {thisPhone === null ? (
          full ? (
            <InlineMessage tone="info">{`It is already on for ${devices?.max} phones, which is the most allowed. Remove one to turn it on here.`}</InlineMessage>
          ) : (
            <TextField label="Name for this phone" hint="Shown in the list below and in the email that confirms it." value={name} onChangeText={setName} maxLength={DEVICE_NAME_MAX} autoCorrect={false} testID="device-sign-in-name" />
          )
        ) : null}
        {devices && devices.items.length > 0 ? (
          <View style={styles.block}>
            <AppText variant="label">Phones it is turned on for</AppText>
            {devices.items.map((device) => (
              <View key={device.id} style={styles.row} testID={`device-${device.id === mine ? 'this' : 'other'}`}>
                <View style={styles.text}>
                  <AppText variant="label">{device.id === mine ? `${device.name} (this phone)` : device.name}</AppText>
                  <AppText variant="caption" tone="muted">
                    {`${device.platform === 'ios' ? 'iPhone' : 'Android'}. Turned on ${formatDateTime(device.addedAt)}. ${device.lastUsedAt ? `Last used ${formatDateTime(device.lastUsedAt)}.` : 'Not used yet.'}`}
                  </AppText>
                </View>
                <Button label="Remove" variant="ghost" onPress={() => remove.run(device)} disabled={busy} testID={`device-remove-${device.id === mine ? 'this' : 'other'}`} />
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  block: { gap: spacing.md },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  text: { flex: 1, gap: spacing.xs },
});
