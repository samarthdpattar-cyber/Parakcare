plugins {
    id("com.android.application")
}

android {
    namespace = "com.parkcare.hdmc"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.parkcare.hdmc"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
}
