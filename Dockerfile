FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DATA_DIR=/app/data
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY CHANGELOG.md ./
COPY app ./app
RUN useradd --uid 10001 --no-create-home mailbox && mkdir -p /app/data && chown mailbox /app/data
USER mailbox
EXPOSE 8000
# --no-access-log：不打印访问日志（访问日志里会有 IP）
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--no-server-header"]
