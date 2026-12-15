export const settings = {
  /**
   * true: use in-browser fake data (no backend needed).
   * false: call the real services through the API Gateway at `apiUrl`.
   * Override with VITE_USE_MOCK_API=false in a .env file.
   */
  useMockApi: import.meta.env.VITE_USE_MOCK_API !== 'false',

  /** Base path of the API Gateway, which routes to each service. */
  apiUrl: import.meta.env.VITE_API_URL ?? '/api',

  /**
   * Show the demo accounts on the login page. Always in mock mode; with the real services only when
   * VITE_DEMO_ACCOUNTS=true (local Docker Compose, where the same accounts are created).
   */
  showDemoAccounts: import.meta.env.VITE_USE_MOCK_API !== 'false' || import.meta.env.VITE_DEMO_ACCOUNTS === 'true',
};
