// Samsung Galaxy Watch 4 and later (Wear OS 3+).
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val musicVersion = rootDir.resolve("../VERSION").readText().trim()
fun number(version: String) = version.split('.').fold(0) { all, part -> all * 1000 + part.toInt() }

android {
    namespace = "dev.qnapmusic.wear"
    compileSdk = 35

    defaultConfig {
        // The same package name and signature as the phone app: only then can the two talk.
        applicationId = "dev.qnapmusic"
        minSdk = 30
        targetSdk = 35
        versionCode = number(musicVersion)
        versionName = musicVersion
    }

    buildTypes {
        release { // unsigned: the NAS signs it with its own key, see server/sign.go
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
    }

    // About FragmentActivity, which the watch app does not use.
    lint { disable += "InvalidFragmentVersionForActivityResult" }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation(project(":core"))
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.wear:wear:1.3.0")
    implementation("androidx.wear:wear-input:1.1.0")
    implementation("com.google.android.gms:play-services-wearable:19.0.0")
}
