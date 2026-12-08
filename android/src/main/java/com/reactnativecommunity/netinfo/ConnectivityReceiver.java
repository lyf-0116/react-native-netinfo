/**
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */
package com.reactnativecommunity.netinfo;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.telephony.TelephonyManager;
import android.telephony.SubscriptionManager;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.modules.core.DeviceEventManagerModule;
import com.reactnativecommunity.netinfo.types.CellularGeneration;
import com.reactnativecommunity.netinfo.types.ConnectionType;

import java.math.BigInteger;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.SocketException;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;

import javax.annotation.Nonnull;
import javax.annotation.Nullable;

public abstract class ConnectivityReceiver {

    private final ConnectivityManager mConnectivityManager;
    private final WifiManager mWifiManager;
    private final TelephonyManager mTelephonyManager;
    private final ReactApplicationContext mReactContext;
    public boolean hasListener = false;

    @Nonnull
    private ConnectionType mConnectionType = ConnectionType.UNKNOWN;
    @Nullable
    private CellularGeneration mCellularGeneration = null;
    private boolean mIsInternetReachable = false;
    private Boolean mIsInternetReachableOverride;
    // Operator name of the active data subscription captured with the last
    // connectivity update. Dual-SIM devices can switch the active card without
    // changing ConnectionType/CellularGeneration/reachability, so carrier is
    // part of the change signature.
    @Nullable
    private String mCarrier = null;

    private static String getSubnet(InetAddress inetAddress) throws SocketException {
        NetworkInterface netAddress = NetworkInterface.getByInetAddress(inetAddress);
        List<InterfaceAddress> addresses = netAddress.getInterfaceAddresses();

        short networkPrefixLength = 0;
        for (InterfaceAddress address : addresses) {
            boolean isIpV4 = address.getAddress().getAddress().length == 4;
            if (isIpV4) {
                networkPrefixLength = address.getNetworkPrefixLength();
                break;
            }
        }

        int mask = 0xffffffff << (32 - networkPrefixLength);
        return String.format(
                Locale.US,
                "%d.%d.%d.%d",
                (mask >> 24 & 0xff),
                (mask >> 16 & 0xff),
                (mask >> 8 & 0xff),
                (mask & 0xff));
    }

    ConnectivityReceiver(ReactApplicationContext reactContext) {
        mReactContext = reactContext;
        mConnectivityManager =
                (ConnectivityManager) reactContext.getSystemService(Context.CONNECTIVITY_SERVICE);
        mWifiManager =
                (WifiManager)
                        reactContext.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        mTelephonyManager =
                (TelephonyManager) reactContext.getSystemService(Context.TELEPHONY_SERVICE);
    }

    public abstract void register();

    public abstract void unregister();

    public void getCurrentState(@Nullable final String requestedInterface, final Promise promise) {
        promise.resolve(createConnectivityEventMap(requestedInterface));
    }

    public void setIsInternetReachableOverride(boolean isInternetReachableOverride) {
        this.mIsInternetReachableOverride = isInternetReachableOverride;
        updateConnectivity(
                mConnectionType,
                mCellularGeneration,
                mIsInternetReachable,
                getCurrentCarrier());
    }

    public void clearIsInternetReachableOverride() {
        this.mIsInternetReachableOverride = null;
    }

    ReactApplicationContext getReactContext() {
        return mReactContext;
    }

    ConnectivityManager getConnectivityManager() {
        return mConnectivityManager;
    }

    void updateConnectivity(
            @Nonnull ConnectionType connectionType,
            @Nullable CellularGeneration cellularGeneration,
            boolean isInternetReachableRaw) {
        updateConnectivity(
                connectionType,
                cellularGeneration,
                isInternetReachableRaw,
                getCurrentCarrier());
    }

    void updateConnectivity(
            @Nonnull ConnectionType connectionType,
            @Nullable CellularGeneration cellularGeneration,
            boolean isInternetReachableRaw,
            @Nullable String carrier) {
        boolean isInternetReachable = mIsInternetReachableOverride == null
                ? isInternetReachableRaw
                : mIsInternetReachableOverride;

        // It is possible to get multiple broadcasts for the same connectivity change, so we only
        // update and send an event when the connectivity has indeed changed.
        boolean connectionTypeChanged = connectionType != mConnectionType;
        boolean cellularGenerationChanged = cellularGeneration != mCellularGeneration;
        boolean isInternetReachableChanged = isInternetReachable != mIsInternetReachable;
        boolean carrierChanged = !java.util.Objects.equals(carrier, mCarrier);

        if (connectionTypeChanged
                || cellularGenerationChanged
                || isInternetReachableChanged
                || carrierChanged) {
            mConnectionType = connectionType;
            mCellularGeneration = cellularGeneration;
            mIsInternetReachable = isInternetReachable;
            mCarrier = carrier;
            if (hasListener) {
                sendConnectivityChangedEvent();
            }
        }
    }

    /**
     * Resolve the operator name for the currently active data subscription.
     *
     * <p>The default {@link TelephonyManager} is not subscription-aware and can keep returning
     * the previous SIM's operator after a dual-SIM data switch. On API 24+ we ask the
     * SubscriptionManager for the default data subscription and query a
     * subscription-specific TelephonyManager. Any permission/device failure falls back to the
     * legacy global lookup so behavior on old/locked devices is unchanged.
     */
    @Nullable
    protected String getCurrentCarrier() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                SubscriptionManager subscriptionManager =
                        (SubscriptionManager) mReactContext.getSystemService(
                                Context.TELEPHONY_SUBSCRIPTION_SERVICE);
                if (subscriptionManager != null) {
                    int defaultDataSubscriptionId =
                            SubscriptionManager.getDefaultDataSubscriptionId();
                    if (defaultDataSubscriptionId >= 0 && mTelephonyManager != null) {
                        TelephonyManager subscriptionTelephonyManager =
                                mTelephonyManager.createForSubscriptionId(
                                        defaultDataSubscriptionId);
                        String carrier = subscriptionTelephonyManager.getNetworkOperatorName();
                        if (carrier != null && !carrier.isEmpty()) {
                            return carrier;
                        }
                    }
                }
            } catch (RuntimeException ignored) {
                // Some devices restrict subscription APIs; fall through to the legacy lookup.
            }
        }

        if (mTelephonyManager == null) {
            return null;
        }
        try {
            String carrier = mTelephonyManager.getNetworkOperatorName();
            return carrier != null && !carrier.isEmpty() ? carrier : null;
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    protected void sendConnectivityChangedEvent() {
        getReactContext()
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                .emit("netInfo.networkStatusDidChange", createConnectivityEventMap(null));
    }

    protected WritableMap createConnectivityEventMap(@Nullable final String requestedInterface) {
        WritableMap event = Arguments.createMap();

        // Add if WiFi is ON or OFF
        if (NetInfoUtils.isAccessWifiStatePermissionGranted(getReactContext())) {
            boolean isEnabled = false;
            if (mWifiManager != null) {
              isEnabled = mWifiManager.isWifiEnabled();
            }
            event.putBoolean("isWifiEnabled", isEnabled);
        }

        // Add the connection type information
        event.putString("type", requestedInterface != null ? requestedInterface : mConnectionType.label);

        // Add the connection state information
        boolean isConnected =
                !mConnectionType.equals(ConnectionType.NONE)
                && !mConnectionType.equals(ConnectionType.UNKNOWN);
        event.putBoolean("isConnected", isConnected);

        // Add the internet reachable information
        event.putBoolean(
                "isInternetReachable",
                mIsInternetReachable && (requestedInterface == null || requestedInterface.equals(mConnectionType.label)));

        // Add the details, if there are any
        String detailsInterface = requestedInterface != null ? requestedInterface : mConnectionType.label;
        WritableMap details = createDetailsMap(detailsInterface);
        if (isConnected) {
            boolean isConnectionExpensive =
                    getConnectivityManager() == null ? true : getConnectivityManager().isActiveNetworkMetered();
            details.putBoolean("isConnectionExpensive", isConnectionExpensive);
        }
        event.putMap("details", details);

        return event;
    }

    private WritableMap createDetailsMap(@Nonnull String detailsInterface) {
        WritableMap details = Arguments.createMap();
        switch (detailsInterface) {
            case "cellular":
                // Add the cellular generation, if we have one
                if (mCellularGeneration != null) {
                    details.putString("cellularGeneration", mCellularGeneration.label);
                }

                // Add the network operator name, if there is one
                String carrier = mCarrier != null ? mCarrier : getCurrentCarrier();
                if (carrier != null) {
                    details.putString("carrier", carrier);
                }
                break;
            case "ethernet":
                try {
                    for (Enumeration<NetworkInterface> en = NetworkInterface.getNetworkInterfaces(); en.hasMoreElements(); ) {
                        NetworkInterface netInterface = en.nextElement();

                        for (Enumeration<InetAddress> ea = netInterface.getInetAddresses(); ea.hasMoreElements(); ) {
                            InetAddress inetAddress = ea.nextElement();
                            if (!inetAddress.isLoopbackAddress() && inetAddress instanceof Inet4Address) {
                                String ipAddress = inetAddress.getHostAddress();
                                details.putString("ipAddress", ipAddress);
                                details.putString("subnet", getSubnet(inetAddress));
                                return details;
                            }
                        }
                    }
                } catch (Exception e) {
                    e.printStackTrace();
                }
                break;
            case "wifi":
                if (NetInfoUtils.isAccessWifiStatePermissionGranted(getReactContext()) && mWifiManager != null) {
                    WifiInfo wifiInfo = mWifiManager.getConnectionInfo();
                    if (wifiInfo != null) {
                        // Get the SSID
                        try {
                            String initialSSID = wifiInfo.getSSID();
                            if (initialSSID != null && !initialSSID.contains("<unknown ssid>")) {
                                // Strip the quotes, if any
                                String ssid = initialSSID.replace("\"", "");
                                details.putString("ssid", ssid);
                            }
                        } catch (Exception e) {
                            // Ignore errors
                        }

                        // Get the BSSID
                        try {
                            String bssid = wifiInfo.getBSSID();
                            if (bssid != null) {
                                details.putString("bssid", bssid);
                            }
                        } catch (Exception e) {
                            // Ignore errors
                        }


                        // Get/parse the wifi signal strength
                        try {
                            int signalStrength =
                                    WifiManager.calculateSignalLevel(wifiInfo.getRssi(), 100);
                            details.putInt("strength", signalStrength);
                        } catch (Exception e) {
                            // Ignore errors
                        }

                        // Get WiFi frequency
                        try {
                            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.LOLLIPOP) {
                                int frequency = wifiInfo.getFrequency();
                                details.putInt("frequency", frequency);
                            }
                        } catch (Exception e) {
                            // Ignore errors
                        }

                        // Get the IP address
                        try {
                            byte[] ipAddressByteArray =
                                    BigInteger.valueOf(wifiInfo.getIpAddress()).toByteArray();
                            NetInfoUtils.reverseByteArray(ipAddressByteArray);
                            InetAddress inetAddress = InetAddress.getByAddress(ipAddressByteArray);
                            String ipAddress = inetAddress.getHostAddress();
                            details.putString("ipAddress", ipAddress);
                        } catch (Exception e) {
                            // Ignore errors
                        }

                        // Get the subnet mask
                        try {
                            byte[] ipAddressByteArray =
                                    BigInteger.valueOf(wifiInfo.getIpAddress()).toByteArray();
                            NetInfoUtils.reverseByteArray(ipAddressByteArray);
                            InetAddress inetAddress = InetAddress.getByAddress(ipAddressByteArray);
                            details.putString("subnet", getSubnet(inetAddress));
                        } catch (Exception e) {
                            // Ignore errors
                        }

                        // Get the link speed
                        try {
                            int linkSpeed =
                                    wifiInfo.getLinkSpeed();
                            details.putInt("linkSpeed", linkSpeed);
                        } catch (Exception e) {
                            // Ignore errors
                        }

                        // Get the current receive link speed in Mbps
                        try {
                            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                                int rxLinkSpeed =
                                        wifiInfo.getRxLinkSpeedMbps();
                                details.putInt("rxLinkSpeed", rxLinkSpeed);
                            }
                        } catch (Exception e) {
                            // Ignore errors
                        }

                        // Get the current transmit link speed in Mbps
                        try {
                            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                                int txLinkSpeed =
                                        wifiInfo.getTxLinkSpeedMbps();
                                details.putInt("txLinkSpeed", txLinkSpeed);
                            }
                        } catch (Exception e) {
                            // Ignore errors
                        }
                    }
                }
                break;
        }
        return details;
    }
}
