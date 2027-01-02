plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val appVersion = providers.gradleProperty("appVersion").orElse("5.4.7").get()
val appVersionCode = providers.gradleProperty("appVersionCode").orElse("50407").get().toInt()
val signingPath = providers.gradleProperty("androidKeystorePath").orNull
val signingStorePassword = providers.gradleProperty("androidKeystorePassword").orNull
val signingKeyAlias = providers.gradleProperty("androidKeyAlias").orNull
val signingKeyPassword = providers.gradleProperty("androidKeyPassword").orNull
val hasReleaseSigning = !signingPath.isNullOrBlank() &&
    !signingStorePassword.isNullOrBlank() &&
    !signingKeyAlias.isNullOrBlank() &&
    !signingKeyPassword.isNullOrBlank()

android {
    namespace = "com.banke.rasane"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.banke.rasane"
        minSdk = 26
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersion
    }

    buildFeatures {
        buildConfig = true
    }

    if (hasReleaseSigning) {
        signingConfigs {
            create("release") {
                storeFile = file(signingPath!!)
                storePassword = signingStorePassword
                keyAlias = signingKeyAlias
                keyPassword = signingKeyPassword
            }
        }
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}
