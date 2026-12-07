import { defineConfig } from './vendor/zbc/src/index'

export default defineConfig({
  project: 'croft',
  environments: ['production', 'preview'],
  // Secrets open through the Key Broker (a browser sign-in, no age key; an age
  // key named in SOPS_AGE_KEY_FILE is used instead). The broker also holds the
  // Cloudflare root token: croft-deploy-token mints through it, so
  // CLOUDFLARE_ROOT_TOKEN is read from no file.
  keyBroker: { url: 'https://keys.zabaca.com', rootToken: 'CLOUDFLARE_ROOT_TOKEN' },
})
