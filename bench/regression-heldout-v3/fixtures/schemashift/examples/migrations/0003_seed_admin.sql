INSERT INTO users (name, email) VALUES ('Admin', 'admin@example.com');

-- migrate:down
DELETE FROM users WHERE email = 'admin@example.com';
