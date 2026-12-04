/**
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 */

import {NetInfoConfiguration, NetInfoState} from './types';

export const DEVICE_CONNECTIVITY_EVENT = 'netInfo.networkStatusDidChange';

// Certain properties are optional when sent by the native module and are handled by the JS code
export type NetInfoNativeModuleState = Pick<
  NetInfoState,
  Exclude<keyof NetInfoState, 'isInternetReachable'>
> & {isInternetReachable?: boolean};

export interface Events {
  [DEVICE_CONNECTIVITY_EVENT]: NetInfoNativeModuleState;
}

export interface NetInfoNativeModule {
  configure: (config: Partial<NetInfoConfiguration>) => void;
  getCurrentState: (
    requestedInterface?: string,
  ) => Promise<NetInfoNativeModuleState>;
  addListener<K extends keyof Events>(
    type: K,
    listener: (event: Events[K]) => void,
  ): void;
  removeListeners<K extends keyof Events>(
    type: K,
    listener: (event: Events[K]) => void,
  ): void;
}

export type NetInfoInternetReachabilityChangeListener = (
  isInternetReachable: boolean | null | undefined,
  // Monotonic ordering token of the connectivity generation the reachability
  // check was launched for. It lives in the same sequence domain as the state
  // revisions owned by `State`, so late probe results can be compared against
  // the currently committed generation.
  sequence?: number,
) => void;
