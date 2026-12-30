import { KIMI_SELECTOR_VERSION, createKimiAdapter } from '../adapters/kimi/adapter'
import { bootContentScript } from '../adapters/shared/content-script-bootstrap'
import { createLoginProbeExtensionHandler } from '../adapters/shared/login-probe'

void bootContentScript({
  platform: 'kimi',
  selectorVersion: KIMI_SELECTOR_VERSION,
  createAdapter: createKimiAdapter,
  createExtensionHandler: createLoginProbeExtensionHandler({
    platformName: 'Kimi',
    loginUrlKeywords: ['/login', '/signin', '/auth', 'passport'],
    loginBodyPattern: /登录\s*Kimi|手机号登录|微信登录|扫码登录|立即登录|log in|sign in/i,
  }),
})
