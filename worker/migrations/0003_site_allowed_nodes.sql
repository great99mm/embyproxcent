-- 源站可用推流机范围：NULL 表示全部推流机可用，JSON 数组表示仅允许勾选的节点（空数组表示不调度推流机）。
ALTER TABLE sites ADD COLUMN allowed_node_ids_json TEXT;
