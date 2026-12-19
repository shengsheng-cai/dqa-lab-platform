// Jenkins 流水線：抓程式碼 → 裝依賴 → 靜態檢查 → 單元測試
// 步驟本身沿用 Makefile 的 make lint / make test，這裡只負責串起來與分階段顯示結果。
// 不跑 E2E（Playwright 要另外下載瀏覽器，太重）；E2E 由 GitHub Actions 負責。
pipeline {
    agent any

    options {
        // 卡住超過 30 分鐘就自動中止
        timeout(time: 30, unit: 'MINUTES')
        // 只保留最近 10 次建置紀錄
        buildDiscarder(logRotator(numToKeepStr: '10'))
        timestamps()
    }

    stages {
        stage('Checkout') {
            steps {
                // 抓的是「這個 Jenkinsfile 所在的那一版」程式碼
                checkout scm
                sh 'git log -1 --oneline'
            }
        }

        stage('Install') {
            steps {
                // Makefile 發現有 venv/bin/python 就會改用它
                sh '''
                    python3 -m venv venv
                    venv/bin/pip install -r backend/requirements.txt
                    cd client && npm install
                '''
            }
        }

        stage('Lint') {
            steps {
                sh 'make lint'
            }
        }

        stage('Test') {
            steps {
                sh 'make test'
            }
        }
    }

    post {
        success {
            echo '全部通過'
        }
        failure {
            echo '有階段失敗，請看上面哪一個階段是紅色'
        }
    }
}
