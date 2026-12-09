// pm2 config for a plain VPS without Docker:
//   npm i -g pm2
//   pm2 start deploy/ecosystem.config.cjs
//   pm2 save && pm2 startup     # restart on reboot
module.exports = {
  apps: [
    {
      name: 'matka-board',
      script: 'server.js',
      cwd: __dirname + '/..',
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1', // keep private; put nginx/Caddy with HTTPS in front
        PORT: '5173',
        DATA_DIR: 'data',
        TRUST_PROXY: '1',
        POLL_SECONDS: '60',
      },
      autorestart: true,
      max_restarts: 50,
      restart_delay: 5000,
      max_memory_restart: '600M',
      time: true,
    },
  ],
};
