# 试世界
Render 免费部署：New Web Service -> 连接本仓库 -> Runtime Node, Build: npm install, Start: npm start, Plan: Free。
自定义域名 tryworld.cn 在 Render Settings > Custom Domains 添加，按提示在阿里云加 CNAME。
防休眠：GitHub Actions 每10分钟访问 /healthz。
