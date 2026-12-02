module.exports = {
  apps: [
    {
      name: "docai",
      cwd: "D:/docAI",
      script: "D:/docAI/.venv/Scripts/python.exe",
      args: ["-m", "quotation_service"],
      interpreter: "none",
      autorestart: true,
      watch: false
    },
    {
      name: "appnote",
      cwd: "D:/ApprovalNote",
      script: "src/server.js",
      interpreter: "node",
      autorestart: true,
      watch: false
    }
  ]
};
