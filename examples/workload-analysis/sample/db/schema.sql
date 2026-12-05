CREATE TABLE items (id INT, category TEXT);
CREATE TABLE details (item_id INT, name TEXT);
SELECT i.category, COUNT(*) FROM items i
JOIN details d ON d.item_id = i.id GROUP BY i.category ORDER BY i.category;
