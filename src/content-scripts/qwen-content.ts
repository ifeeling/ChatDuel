import { QWEN_SELECTOR_VERSION, createQwenAdapter } from '../adapters/qwen/adapter'
import { bootContentScript } from '../adapters/shared/content-script-bootstrap'
import { createLoginProbeExtensionHandler } from '../adapters/shared/login-probe'

void bootContentScript({
  platform: 'qwen',
  selectorVersion: QWEN_SELECTOR_VERSION,
  createAdapter: createQwenAdapter,
  createExtensionHandler: createLoginProbeExtensionHandler({
    platformName: 'Qwen',
    loginUrlKeywords: ['/auth', '/login', '/signin', '/sign-in'],
    loginBodyPattern: /log in|sign in|sign up|continue with google|登录|注册/i,
  }),
})
