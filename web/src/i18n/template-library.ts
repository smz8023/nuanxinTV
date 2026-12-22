export const libraryZh = {
  manage: '模板管理', create: '新建模板', sync: '同步上游', syncing: '正在校验和同步素材…',
  syncHelp: '首次同步会发布现有模板。以后新增的模板先存为草稿，保留本地修改和下架状态。',
  lastSync: '上次同步', draft: '未发布', live: '已发布', publish: '发布给所有用户',
  name: '模板名称', description: '简介', prompt: '导演提示词', category: '分类', order: '排序值（小的靠前）',
  featured: '优先推荐', cover: '封面 · JPG、PNG 或 WebP，最大 10 MB', video: '预览 · MP4，最大 128 MB',
  aspect: '画幅', project: '从项目当前画布创建', emptyProject: '不选项目', workflow: '上传工作流 JSON，最大 2 MB',
  sourceHelp: '可选择一个项目或上传含 nodes 和 edges 的工作流。只分享节点结构、提示词和台词等内容，发布前请检查是否包含私人信息。两项都留空时，请填写简介或导演提示词。',
  remove: '确认删除', removed: '模板已删除', saved: '已保存', synced: '同步完成', empty: '没有匹配的模板',
  conflict: '模板库正在更新或已被修改，请刷新后重试。', failed: '操作失败，请检查名称、工作流和文件格式或大小。',
  syncFailed: '同步失败，仍保留上一次可用的模板。', loadFailed: '读取模板库失败，请重试。', count: '套模板',
  categories: { 'short-drama': '短剧', 'comic-drama': '漫剧', 'pet-ip': '萌宠 IP', 'game-ad': '游戏买量',
    mv: '科幻 MV', commercial: '广告带货', lipsync: '口型同步', '3d-stage': '3D 舞台', custom: '工作流' },
};

export const libraryEn: typeof libraryZh = {
  manage: 'Manage templates', create: 'New template', sync: 'Sync catalog', syncing: 'Verifying and syncing files…',
  syncHelp: 'The initial sync publishes existing templates. Later additions start as drafts. Local changes and visibility are preserved.',
  lastSync: 'Last sync', draft: 'Draft', live: 'Published', publish: 'Publish to all users',
  name: 'Template name', description: 'Description', prompt: 'Director prompt', category: 'Category', order: 'Order (lower first)',
  featured: 'Prioritize', cover: 'Cover · JPG, PNG or WebP up to 10 MB', video: 'Preview · MP4 up to 128 MB',
  aspect: 'Aspect ratio', project: 'Use the active canvas of a project', emptyProject: 'No project', workflow: 'Workflow JSON up to 2 MB',
  sourceHelp: 'Choose a project or upload JSON containing nodes and edges. Check the shared layout, prompts and dialogue for private information. Without a workflow, provide a description or prompt.',
  remove: 'Confirm deletion', removed: 'Template deleted', saved: 'Saved', synced: 'Sync complete', empty: 'No matching templates',
  conflict: 'The library is busy or has changed. Refresh and try again.', failed: 'Check the name, workflow, file formats and sizes.',
  syncFailed: 'Sync failed. The previous catalog is still available.', loadFailed: 'Could not load templates. Try again.', count: 'templates',
  categories: { 'short-drama': 'Short drama', 'comic-drama': 'Motion comic', 'pet-ip': 'Pet IP', 'game-ad': 'Game ads',
    mv: 'Sci-Fi & MV', commercial: 'Commercial', lipsync: 'Lip sync', '3d-stage': '3D stage', custom: 'Workflow' },
};
