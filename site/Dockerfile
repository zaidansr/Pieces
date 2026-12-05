FROM nginx:stable-alpine
COPY . /usr/share/nginx/html
RUN printf 'server {\n  listen 8080;\n  root /usr/share/nginx/html;\n  index index.html;\n  include /etc/nginx/mime.types;\n  types { model/gltf-binary glb; }\n  gzip on;\n  gzip_types text/plain text/css application/javascript application/json model/gltf-binary;\n}\n' > /etc/nginx/conf.d/default.conf
EXPOSE 8080
