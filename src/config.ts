interface ZbcConfig {
  project: string
  environments: string[]
  /**
   * The project's Key Broker (`zbc add key-broker`). When set, the CLI asks it
   * to open a secrets.yaml and reads no age key from this machine, unless one
   * is named in the environment (`SOPS_AGE_KEY`, `SOPS_AGE_KEY_FILE`).
   */
  keyBroker?: {
    /** Where it answers, e.g. `https://keys.example.com`. */
    url: string
    /** The audience a GitHub Actions token is minted for. Default: the URL's origin. */
    audience?: string
    /**
     * A secret name, e.g. `CLOUDFLARE_ROOT_TOKEN`. The broker holds the root
     * token and secrets.yaml carries none: a module that mints a token with
     * the secret of this name has the broker make the call. An environment
     * variable of the same name is the root itself, and is used instead.
     */
    rootToken?: string
  }
}

export function defineConfig(config: ZbcConfig): ZbcConfig {
  return config
}
