// pm2 process list for the EC2 server. Started by setup-server.sh / deploy.sh:
//   pm2 start /opt/interninfotech/backend/deploy/ecosystem.config.cjs
const APP_DIR = process.env.APP_DIR || '/opt/interninfotech';

module.exports = {
  apps: [
    {
      name: 'backend',
      cwd: `${APP_DIR}/backend`,
      script: 'src/server.js',
      node_args: '--env-file=.env',
      env: { NODE_ENV: 'production' },
      max_memory_restart: '700M',
      time: true,
    },
    {
      name: 'frontend',
      cwd: `${APP_DIR}/frontend`,
      script: 'node_modules/next/dist/bin/next',
      args: 'start -H 127.0.0.1 -p 3000',
      env: { NODE_ENV: 'production' },
      max_memory_restart: '700M',
      time: true,
    },
  ],
};
